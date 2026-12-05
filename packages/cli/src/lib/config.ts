// CLI configuration management

import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { z } from "zod";
import { atomicWriteFileSync } from "./utils";

// Zod schema for config validation
const RegistryConfigSchema = z.object({
  url: z.string().url().optional(),
  remote: z.string().url().optional(),
  manifestUrl: z.string().url().optional(),
  verifyIntegrity: z.boolean().optional(),
  cachePath: z.string().optional(),
  metaPath: z.string().optional(),
  autoRefresh: z.boolean().optional(),
  cacheTtl: z.number().int().min(0).max(86400 * 30).optional(), // Max 30 days
  timeoutMs: z.number().int().min(100).max(60000).optional(), // 100ms to 60s
}).strict().partial();

const UpdatesConfigSchema = z.object({
  autoCheck: z.boolean().optional(),
  autoUpdate: z.boolean().optional(),
  channel: z.enum(["stable", "beta"]).optional(),
  lastCheck: z.string().nullable().optional(),
  latestKnownVersion: z.string().nullable().optional(),
}).strict().partial();

const SkillsConfigSchema = z.object({
  personalDir: z.string().optional(),
  projectDir: z.string().optional(),
  preferProject: z.boolean().optional(),
}).strict().partial();

const OutputConfigSchema = z.object({
  color: z.boolean().optional(),
  json: z.boolean().optional(),
}).strict().partial();

const LocalPromptsConfigSchema = z.object({
  enabled: z.boolean().optional(),
  dir: z.string().optional(),
}).strict().partial();

const AnalyticsConfigSchema = z.object({
  enabled: z.boolean().optional(),
}).strict().partial();

const BudgetsConfigSchema = z.object({
  monthlyCapUsd: z.number().min(0).max(100000).nullable().optional(),
  perRunCapUsd: z.number().min(0).max(10000).nullable().optional(),
  alertsEnabled: z.boolean().optional(),
}).strict().partial();

export const PartialConfigSchema = z.object({
  registry: RegistryConfigSchema.optional(),
  updates: UpdatesConfigSchema.optional(),
  skills: SkillsConfigSchema.optional(),
  output: OutputConfigSchema.optional(),
  localPrompts: LocalPromptsConfigSchema.optional(),
  analytics: AnalyticsConfigSchema.optional(),
  budgets: BudgetsConfigSchema.optional(),
}).strict().partial();

export interface JfpConfig {
  registry: {
    url: string;
    remote: string;
    manifestUrl: string;
    verifyIntegrity?: boolean;
    cachePath: string;
    metaPath: string;
    autoRefresh: boolean;
    cacheTtl: number;
    timeoutMs: number;
  };
  updates: {
    autoCheck: boolean;
    autoUpdate: boolean;
    channel: "stable" | "beta";
    lastCheck: string | null;
    latestKnownVersion?: string | null;
  };
  skills: {
    personalDir: string;
    projectDir: string;
    preferProject: boolean;
  };
  output: {
    color: boolean;
    json: boolean;
  };
  localPrompts: {
    enabled: boolean;
    dir: string;
  };
  analytics: {
    enabled: boolean;
  };
  budgets: {
    monthlyCapUsd: number | null;
    perRunCapUsd: number | null;
    alertsEnabled: boolean;
  };
}

// Allow overriding home directory for testing via JFP_HOME env var
export function getHomeDir(env = process.env): string {
  return env.JFP_HOME || env.HOME || homedir();
}

// Dynamic config directory (respects JFP_HOME/XDG_CONFIG_HOME env vars)
export function getConfigDir(env = process.env): string {
  const configHome = env.XDG_CONFIG_HOME || join(getHomeDir(env), ".config");
  return join(configHome, "jfp");
}

function getConfigFile(env = process.env): string {
  return join(getConfigDir(env), "config.json");
}

const DEFAULT_REGISTRY_URL = "https://jeffreysprompts.com/api/prompts";
const DEFAULT_CACHE_TTL = 3600;

function storedRegistryUrl(
  registry?: Partial<JfpConfig["registry"]>,
  fallback = DEFAULT_REGISTRY_URL,
): string {
  // Both names have been exposed by `config set`. Older writes could leave
  // the other name at its default; retain the custom URL in that case. If
  // both are custom and disagree, remote remains authoritative as before.
  if (registry?.url && (!registry.remote || registry.remote === DEFAULT_REGISTRY_URL)) {
    return registry.url;
  }
  return registry?.remote ?? fallback;
}

// Create default config with dynamic paths (respects JFP_HOME/XDG_CONFIG_HOME env vars)
export function createDefaultConfig(env = process.env): JfpConfig {
  const configDir = getConfigDir(env);
  const home = getHomeDir(env);
  const userConfigDir = env.XDG_CONFIG_HOME || join(home, ".config");

  return {
    registry: {
      url: DEFAULT_REGISTRY_URL,
      remote: DEFAULT_REGISTRY_URL,
      manifestUrl: "https://jeffreysprompts.com/registry.manifest.json",
      verifyIntegrity: false,
      cachePath: join(configDir, "registry.json"),
      metaPath: join(configDir, "registry.meta.json"),
      autoRefresh: true,
      cacheTtl: DEFAULT_CACHE_TTL,
      timeoutMs: 2000,
    },
    updates: {
      autoCheck: true,
      autoUpdate: false,
      channel: "stable",
      lastCheck: null,
      latestKnownVersion: null,
    },
    skills: {
      personalDir: join(userConfigDir, "claude", "skills"),
      projectDir: ".claude/skills",
      preferProject: false,
    },
    output: {
      color: true,
      json: false,
    },
    localPrompts: {
      enabled: true,
      dir: join(configDir, "local"),
    },
    analytics: {
      enabled: false,
    },
    budgets: {
      monthlyCapUsd: null,
      perRunCapUsd: null,
      alertsEnabled: true,
    },
  };
}

// Use createDefaultConfig() instead — a module-level singleton would be stale
// if JFP_HOME is set after module import.

function parseEnvNumber(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function applyEnvOverrides(config: JfpConfig, env = process.env): JfpConfig {
  const registryUrl = env.JFP_REGISTRY_URL;
  const cacheTtl = parseEnvNumber(env.JFP_CACHE_TTL);
  const noColor = env.JFP_NO_COLOR;

  return {
    ...config,
    registry: {
      ...config.registry,
      url: registryUrl ?? config.registry.url,
      remote: registryUrl ?? config.registry.remote,
      cacheTtl: cacheTtl ?? config.registry.cacheTtl,
    },
    output: {
      ...config.output,
      color: noColor ? false : config.output.color,
    },
  };
}

export function loadStoredConfig(env = process.env, options: { strict?: boolean } = {}): JfpConfig {
  const configFile = getConfigFile(env);
  const defaultConfig = createDefaultConfig(env);

  if (!existsSync(configFile)) {
    return defaultConfig;
  }
  try {
    const raw = readFileSync(configFile, "utf-8");
    const jsonParsed = JSON.parse(raw);

    // Long-lived readers must not enable default network access or change
    // directories because they observed a partially written configuration.
    if (options.strict) PartialConfigSchema.parse(jsonParsed);

    // Validate sections independently so one error doesn't nuke the whole config
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed: any = {};
    
    if (jsonParsed.registry) {
      const res = RegistryConfigSchema.safeParse(jsonParsed.registry);
      if (res.success) parsed.registry = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] registry errors:", res.error.flatten());
    }
    if (jsonParsed.updates) {
      const res = UpdatesConfigSchema.safeParse(jsonParsed.updates);
      if (res.success) parsed.updates = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] updates errors:", res.error.flatten());
    }
    if (jsonParsed.skills) {
      const res = SkillsConfigSchema.safeParse(jsonParsed.skills);
      if (res.success) parsed.skills = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] skills errors:", res.error.flatten());
    }
    if (jsonParsed.output) {
      const res = OutputConfigSchema.safeParse(jsonParsed.output);
      if (res.success) parsed.output = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] output errors:", res.error.flatten());
    }
    if (jsonParsed.localPrompts) {
      const res = LocalPromptsConfigSchema.safeParse(jsonParsed.localPrompts);
      if (res.success) parsed.localPrompts = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] localPrompts errors:", res.error.flatten());
    }
    if (jsonParsed.analytics) {
      const res = AnalyticsConfigSchema.safeParse(jsonParsed.analytics);
      if (res.success) parsed.analytics = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] analytics errors:", res.error.flatten());
    }
    if (jsonParsed.budgets) {
      const res = BudgetsConfigSchema.safeParse(jsonParsed.budgets);
      if (res.success) parsed.budgets = res.data;
      else if (env.JFP_DEBUG) console.warn("[Config] budgets errors:", res.error.flatten());
    }

    const registryUrl = storedRegistryUrl(parsed.registry);
    const merged: JfpConfig = {
      ...defaultConfig,
      ...parsed,
      registry: { ...defaultConfig.registry, ...parsed.registry, url: registryUrl, remote: registryUrl },
      updates: { ...defaultConfig.updates, ...parsed.updates },
      skills: { ...defaultConfig.skills, ...parsed.skills },
      output: { ...defaultConfig.output, ...parsed.output },
      localPrompts: { ...defaultConfig.localPrompts, ...parsed.localPrompts },
      analytics: { ...defaultConfig.analytics, ...parsed.analytics },
      budgets: { ...defaultConfig.budgets, ...parsed.budgets },
    };
    return merged;
  } catch (error) {
    if (options.strict) throw error;
    return defaultConfig;
  }
}

export function loadConfig(env = process.env, options: { strict?: boolean } = {}): JfpConfig {
  return applyEnvOverrides(loadStoredConfig(env, options), env);
}

export function saveConfig(config: Partial<JfpConfig>, env = process.env): void {
  const configFile = getConfigFile(env);
  // Reads may fall back to defaults. A partial write must preserve the rest
  // of the file, including when another CLI version owns an unknown field.
  const base = loadStoredConfig(env, { strict: true });
  // Normalize only the supplied endpoints so partial writes can replace the
  // stored URL, while unrelated settings preserve it. Full/default-spread
  // callers receive the same compatibility behavior as stored config reads.
  const registryUrl = storedRegistryUrl(config.registry, base.registry.remote);
  const merged: JfpConfig = {
    ...base,
    ...config,
    registry: { ...base.registry, ...config.registry, url: registryUrl, remote: registryUrl },
    updates: { ...base.updates, ...config.updates },
    skills: { ...base.skills, ...config.skills },
    output: { ...base.output, ...config.output },
    localPrompts: { ...base.localPrompts, ...config.localPrompts },
    analytics: { ...base.analytics, ...config.analytics },
    budgets: { ...base.budgets, ...config.budgets },
  };
  
  const content = JSON.stringify(merged, null, 2);
  atomicWriteFileSync(configFile, content);
}

export function resetConfig(env = process.env): JfpConfig {
  const defaults = createDefaultConfig(env);
  atomicWriteFileSync(getConfigFile(env), JSON.stringify(defaults, null, 2));
  return defaults;
}

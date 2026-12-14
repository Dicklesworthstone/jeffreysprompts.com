// Registry loader with stale-while-revalidate pattern

import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { prompts as bundledPrompts, bundles as bundledBundles, workflows as bundledWorkflows } from "@jeffreysprompts/core/prompts";
import { MAX_WORKFLOW_FILE_BYTES, workflowDefinitionSchema, PromptSchema } from "@jeffreysprompts/core/prompts/schema";
import type { RegistryPayload } from "@jeffreysprompts/core/export";
import { loadConfig, type JfpConfig } from "./config";
import { getLibraryAccount, readDeviceLibrary, readCachedPackPrompts, readOfflineLibrary, toOfflineLibraryPrompt } from "./offline";
import chalk from "chalk";
import { atomicWriteFileSync } from "./utils";

export interface RegistryMeta {
  version: string;
  etag: string | null;
  fetchedAt: string;
  promptCount: number;
  feed?: string;
  cacheChecksum?: string;
  integrity?: { checksum: string; source: string };
}

export interface LoadedRegistry {
  prompts: Prompt[];
  /** Published feed before account caches and local overrides are merged. */
  publicPrompts?: Prompt[];
  /** Published feed plus scratchpad overrides, without private cached documents. */
  localCatalogPrompts?: Prompt[];
  bundles: Bundle[];
  workflows: Workflow[];
  meta: RegistryMeta | null;
  source: "cache" | "remote" | "bundled";
  notModified?: boolean;
}

interface RegistryLoadOptions {
  /** Use only on-disk and embedded prompts; never fetch or revalidate. */
  offline?: boolean;
  /** Include cached account-library and premium-pack content in the local catalog. */
  includeAccountCache?: boolean;
  /** Exclude scratchpad overrides when resolving an explicitly published record. */
  includeLocalPrompts?: boolean;
  /** Search historical account snapshots on this device (explicit --local). */
  includeDeviceHistory?: boolean;
  /** Reject incomplete reads so a long-lived consumer can keep its last snapshot. */
  strict?: boolean;
}

interface RegistryPayloadLike {
  prompts: Prompt[];
  bundles?: Bundle[];
  workflows?: Workflow[];
  version?: string;
  meta?: unknown;
}

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(path: string, value: unknown): void {
  const content = JSON.stringify(value, null, 2);
  atomicWriteFileSync(path, content);
}

function validatePromptArray(value: unknown): { prompts: Prompt[]; invalidCount: number; isArray: boolean } {
  if (!Array.isArray(value)) {
    return { prompts: [], invalidCount: 0, isArray: false };
  }

  const prompts: Prompt[] = [];
  let invalidCount = 0;
  for (const item of value) {
    const result = PromptSchema.safeParse(item);
    if (result.success) {
      prompts.push(result.data as Prompt);
    } else {
      invalidCount += 1;
    }
  }

  return { prompts, invalidCount, isArray: true };
}

function mergeById<T extends { id: string }>(base: T[], extras: T[], overwrite = true): T[] {
  if (!extras.length) return base;
  const merged = base.slice();
  const indexById = new Map(merged.map((item, index) => [item?.id, index]));
  for (const item of extras) {
    const index = indexById.get(item.id);
    if (index === undefined) {
      indexById.set(item.id, merged.length);
      merged.push(item);
    } else if (overwrite) {
      merged[index] = item;
    }
  }
  return merged;
}

function composePromptSources(
  basePrompts: Prompt[],
  packPrompts: Prompt[],
  offlinePrompts: Prompt[],
  localPrompts: Prompt[]
): Prompt[] {
  const withPacks = mergeById(basePrompts, packPrompts);
  const withOffline = mergeById(withPacks, offlinePrompts, false);
  return mergeById(withOffline, localPrompts);
}

function getConditionalEtag(hasCache: boolean, meta: RegistryMeta | null): string | null {
  // A legacy offline snapshot is still readable, but its ETag has no known origin.
  return hasCache && (meta?.feed || meta?.integrity) ? meta.etag : null;
}

function isCacheFresh(meta: RegistryMeta | null, cacheTtlSeconds: number): boolean {
  if (!meta?.fetchedAt) return false;
  const fetchedAt = new Date(meta.fetchedAt).getTime();
  if (!Number.isFinite(fetchedAt)) return false;
  return Date.now() - fetchedAt < cacheTtlSeconds * 1000;
}

function readMarkdownPrompt(path: string, filename: string): unknown {
  const source = readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let body = source;
  let metadata: Record<string, unknown> = {};
  if (/^---[ \t]*\n/.test(source)) {
    const header = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/m.exec(source);
    if (!header) throw new Error("Unclosed YAML frontmatter");
    const parsed: unknown = Bun.YAML.parse(header[1]);
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
      throw new Error("Expected a YAML mapping");
    }
    metadata = (parsed ?? {}) as Record<string, unknown>;
    body = source.slice(header[0].length);
  }
  const stem = filename.slice(0, -3);
  const title = metadata.title ?? stem.replace(/[-_]+/g, " ");
  return {
    id: stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    title,
    description: title,
    category: "workflow",
    tags: ["local"],
    author: "Local",
    version: "1.0.0",
    created: statSync(path).mtime.toISOString().slice(0, 10),
    ...metadata,
    content: body,
  };
}

function loadLocalCatalog(settings: JfpConfig["localPrompts"], strict = false) {
  const catalog: Pick<LoadedRegistry, "prompts" | "workflows"> = { prompts: [], workflows: [] };
  const dir = settings.dir;
  if (!settings.enabled || !existsSync(dir)) return catalog;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (strict) throw error;
    console.warn(chalk.yellow("Warning: Cannot read local prompt directory: " + dir));
    return catalog;
  }
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (!entry.isFile() || !/\.(?:md|json)$/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const workflowFile = entry.name.toLowerCase().endsWith(".workflow.json");
    let parsed: unknown;
    try {
      if (entry.name.toLowerCase().endsWith(".md")) {
        parsed = readMarkdownPrompt(path, entry.name);
      } else {
        const json = readFileSync(path);
        parsed = JSON.parse(json.toString("utf8"));
        if (workflowFile && !Array.isArray(parsed) && !(parsed && typeof parsed === "object" && "content" in parsed)) {
          if (json.length > MAX_WORKFLOW_FILE_BYTES) throw new Error("Workflow JSON must be 256 KiB or smaller.");
          catalog.workflows.push(workflowDefinitionSchema.parse(parsed));
          continue;
        }
      }
    } catch (error) {
      const message = `Invalid local ${workflowFile ? "workflow" : "prompt"} in ${entry.name}: ${(error as Error).message}`;
      if (strict) throw new Error(message, { cause: error });
      console.warn(chalk.yellow(message));
      continue;
    }

    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      const result = PromptSchema.safeParse(item);
      if (result.success) {
        catalog.prompts.push(result.data as Prompt);
      } else if (strict) {
        throw new Error(`Invalid local prompt in ${entry.name}: ${result.error.issues[0]?.message}`);
      } else if (item && typeof item === "object" && "id" in item) {
        console.warn(
          chalk.yellow("Warning: Invalid local prompt in " + entry.name + ":"),
          result.error.issues[0]?.message
        );
      }
    }
  }
  return catalog;
}

async function loadOfflinePrompts(env: NodeJS.ProcessEnv, deviceHistory = false): Promise<Prompt[]> {
  const account = await getLibraryAccount(env);
  const offline = deviceHistory ? readDeviceLibrary(env, account) : readOfflineLibrary(env, account);
  return offline.map(toOfflineLibraryPrompt);
}

type RegistrySettings = JfpConfig["registry"];

const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  version: z.string().min(1),
  checksums: z.object({ registry: z.string() }),
});

function acceptsPromptArray(validation: ReturnType<typeof validatePromptArray>, verified = false): boolean {
  return validation.isArray && (validation.invalidCount === 0 || (!verified && validation.prompts.length > 0));
}

function hasMatchingPromptCounts(payload: RegistryPayloadLike, count: number): boolean {
  if (payload.meta === undefined) return true;
  if (!payload.meta || typeof payload.meta !== "object" || Array.isArray(payload.meta)) return false;
  const meta = payload.meta as Record<string, unknown>;
  return [meta.promptCount, meta.totalPromptCount].every((value) =>
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value === count)
  );
}

function checksum(value: unknown): string {
  return "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function integritySource(settings: RegistrySettings): string {
  // Bind verification and ETags to the selected feed without storing credentials from URLs.
  return checksum([settings.remote, settings.manifestUrl]);
}

export function readRegistryCache(settings: RegistrySettings) {
  const cachedPayload = readJsonFile<RegistryPayloadLike>(settings.cachePath);
  const cachedMeta = readJsonFile<RegistryMeta>(settings.metaPath);
  const foreignFeed = cachedMeta?.feed !== undefined
    ? cachedMeta.feed !== checksum(settings.remote)
    : !!cachedMeta?.integrity && cachedMeta.integrity.source !== integritySource(settings);
  // Cache data and metadata are individually replaced. Discard a mismatched
  // pair if concurrent writers or an interruption separated the two writes.
  const expectedChecksum = cachedMeta?.integrity?.checksum ?? cachedMeta?.cacheChecksum;
  if (foreignFeed || (expectedChecksum && (!cachedPayload || expectedChecksum !== checksum(cachedPayload)))
    || (settings.verifyIntegrity && (!cachedMeta?.integrity || cachedMeta.integrity.source !== integritySource(settings)))) {
    // An older, modified or partially replaced cache must be downloaded and verified first.
    return { cachedPayload: null, cachedMeta: null, foreignFeed };
  }
  return { cachedPayload, cachedMeta, foreignFeed };
}

function storeRegistry(settings: RegistrySettings, payload: RegistryPayloadLike, meta: RegistryMeta): void {
  meta.feed = checksum(settings.remote);
  if (!meta.integrity) meta.cacheChecksum = checksum(payload);
  writeJsonFile(settings.cachePath, payload);
  writeJsonFile(settings.metaPath, meta);
}

async function fetchRegistry(
  settings: RegistrySettings,
  etag?: string | null,
  signal?: AbortSignal
): Promise<{ payload: RegistryPayload | null; meta: RegistryMeta | null; notModified: boolean }> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), settings.timeoutMs);

  try {
    const res = await fetch(settings.remote, {
      headers: etag ? { "If-None-Match": etag } : undefined,
      signal: controller.signal,
    });

    if (res.status === 304) {
      return { payload: null, meta: null, notModified: true };
    }

    if (!res.ok) {
      return { payload: null, meta: null, notModified: false };
    }

    const payload = (await res.json()) as RegistryPayload;
    const promptCount = Array.isArray(payload.prompts) ? payload.prompts.length : 0;
    const meta: RegistryMeta = {
      version: payload.version ?? "unknown",
      etag: res.headers.get("etag"),
      fetchedAt: new Date().toISOString(),
      promptCount,
    };

    if (settings.verifyIntegrity) {
      try {
        const response = await fetch(settings.manifestUrl, { signal: controller.signal });
        if (!response.ok) throw new Error("manifest unavailable");
        const manifest = ManifestSchema.parse(await response.json());
        const digest = checksum(payload);
        if (payload.schemaVersion !== 1
          || manifest.version !== payload.version || manifest.checksums.registry !== digest) {
          throw new Error("registry and manifest do not match");
        }
        meta.integrity = { checksum: digest, source: integritySource(settings) };
      } catch {
        console.warn("Registry verification failed; keeping the previous cache.");
        return { payload: null, meta: null, notModified: false };
      }
    }

    return { payload, meta, notModified: false };
  } catch {
    return { payload: null, meta: null, notModified: false };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Load registry with SWR pattern:
 * 1. Return cached data immediately if available
 * 2. Fetch fresh data in background
 * 3. Fall back to bundled data if no cache and fetch fails
 */
export async function loadRegistry(
  env = process.env,
  options: RegistryLoadOptions = {}
): Promise<LoadedRegistry> {
  const config = loadConfig(env, { strict: options.strict });
  const { cachedPayload, cachedMeta, foreignFeed } = readRegistryCache(config.registry);
  const cachedPromptValidation = validatePromptArray(cachedPayload?.prompts);
  const cachedPrompts = cachedPromptValidation.prompts;
  if (options.strict && !foreignFeed && existsSync(config.registry.cachePath) && (
    !cachedPayload || !cachedPromptValidation.isArray || cachedPromptValidation.invalidCount > 0
    || new Set(cachedPrompts.map((prompt) => prompt.id)).size !== cachedPrompts.length
    || !hasMatchingPromptCounts(cachedPayload, cachedPrompts.length)
  )) {
    throw new Error("Registry cache is incomplete or invalid; keeping the current catalog.");
  }
  const cachedBundles = Array.isArray(cachedPayload?.bundles) ? cachedPayload.bundles : [];
  const cachedWorkflows = Array.isArray(cachedPayload?.workflows) ? cachedPayload.workflows : [];
  
  const local = options.includeLocalPrompts === false
    ? { prompts: [], workflows: [] } : loadLocalCatalog(config.localPrompts, options.strict);
  
  const offlinePrompts = options.includeAccountCache === false ? [] : await loadOfflinePrompts(env, options.includeDeviceHistory);
  const packPrompts = options.includeAccountCache === false ? [] : readCachedPackPrompts(env);

  if (acceptsPromptArray(cachedPromptValidation)) {
    if (!options.offline && !isCacheFresh(cachedMeta, config.registry.cacheTtl) && config.registry.autoRefresh) {
      void refreshRegistry(env).catch(() => undefined);
    }
    return {
      prompts: composePromptSources(cachedPrompts, packPrompts, offlinePrompts, local.prompts),
      publicPrompts: cachedPrompts,
      localCatalogPrompts: mergeById(cachedPrompts, local.prompts),
      bundles: cachedBundles,
      workflows: mergeById(cachedWorkflows, local.workflows),
      meta: cachedMeta,
      source: "cache",
    };
  }

  if (options.offline) {
    return {
      prompts: composePromptSources(bundledPrompts, packPrompts, offlinePrompts, local.prompts),
      publicPrompts: bundledPrompts,
      localCatalogPrompts: mergeById(bundledPrompts, local.prompts),
      bundles: bundledBundles,
      workflows: mergeById(bundledWorkflows, local.workflows),
      meta: null,
      source: "bundled",
    };
  }

  const remote = await fetchRegistry(config.registry);

  const remotePromptValidation = validatePromptArray(remote.payload?.prompts);
  const remotePrompts = remotePromptValidation.prompts;
  if (remote.payload && remote.meta && acceptsPromptArray(remotePromptValidation, config.registry.verifyIntegrity)) {
    const sanitizedPayload: RegistryPayloadLike = {
      ...remote.payload,
      prompts: remotePrompts,
      bundles: Array.isArray(remote.payload.bundles) ? remote.payload.bundles : [],
      workflows: Array.isArray(remote.payload.workflows) ? remote.payload.workflows : [],
    };
    storeRegistry(config.registry, remote.meta.integrity ? remote.payload : sanitizedPayload, remote.meta);
    
    return {
      prompts: composePromptSources(remotePrompts, packPrompts, offlinePrompts, local.prompts),
      publicPrompts: remotePrompts,
      localCatalogPrompts: mergeById(remotePrompts, local.prompts),
      bundles: sanitizedPayload.bundles || [],
      workflows: mergeById(sanitizedPayload.workflows || [], local.workflows),
      meta: remote.meta,
      source: "remote",
    };
  }

  return {
    prompts: composePromptSources(bundledPrompts, packPrompts, offlinePrompts, local.prompts),
    publicPrompts: bundledPrompts,
    localCatalogPrompts: mergeById(bundledPrompts, local.prompts),
    bundles: bundledBundles,
    workflows: mergeById(bundledWorkflows, local.workflows),
    meta: null,
    source: "bundled",
  };
}

/**
 * Force refresh registry from remote
 */
export async function refreshRegistry(
  env = process.env,
  options: { signal?: AbortSignal; strict?: boolean } = {}
): Promise<LoadedRegistry> {
  const config = loadConfig(env, { strict: options.strict });
  const { cachedPayload, cachedMeta } = readRegistryCache(config.registry);
  const cachedPromptValidation = validatePromptArray(cachedPayload?.prompts);
  const cachedPrompts = cachedPromptValidation.prompts;
  const hasCache = acceptsPromptArray(cachedPromptValidation, options.strict);
  const cachedBundles = Array.isArray(cachedPayload?.bundles) ? cachedPayload.bundles : [];
  const cachedWorkflows = Array.isArray(cachedPayload?.workflows) ? cachedPayload.workflows : [];
  
  const local = loadLocalCatalog(config.localPrompts, options.strict);
  
  const offlinePrompts = await loadOfflinePrompts(env);
  const packPrompts = readCachedPackPrompts(env);

  const etag = getConditionalEtag(hasCache, cachedMeta);
  const remote = await fetchRegistry(
    config.registry,
    etag,
    options.signal
  );

  // A disconnected long-lived consumer must not publish a late response.
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error("Registry refresh cancelled");
  }

  if (remote.notModified && etag) {
    const refreshedMeta: RegistryMeta | null = cachedMeta
      ? { ...cachedMeta, fetchedAt: new Date().toISOString() }
      : null;
    if (refreshedMeta) {
      writeJsonFile(config.registry.metaPath, refreshedMeta);
    }
    
    return {
      prompts: composePromptSources(cachedPrompts, packPrompts, offlinePrompts, local.prompts),
      publicPrompts: cachedPrompts,
      localCatalogPrompts: mergeById(cachedPrompts, local.prompts),
      bundles: cachedBundles,
      workflows: mergeById(cachedWorkflows, local.workflows),
      meta: refreshedMeta,
      source: "cache",
      notModified: true,
    };
  }

  const remotePromptValidation = validatePromptArray(remote.payload?.prompts);
  const remotePrompts = remotePromptValidation.prompts;
  if (remote.payload && remote.meta
    && acceptsPromptArray(remotePromptValidation, config.registry.verifyIntegrity || options.strict)
    && (!options.strict || (
      new Set(remotePrompts.map((prompt) => prompt.id)).size === remotePrompts.length
      && hasMatchingPromptCounts(remote.payload, remotePrompts.length)
    ))) {
    const sanitizedPayload: RegistryPayloadLike = {
      ...remote.payload,
      prompts: remotePrompts,
      bundles: Array.isArray(remote.payload.bundles) ? remote.payload.bundles : [],
      workflows: Array.isArray(remote.payload.workflows) ? remote.payload.workflows : [],
    };
    storeRegistry(config.registry, remote.meta.integrity ? remote.payload : sanitizedPayload, remote.meta);
    
    return {
      prompts: composePromptSources(remotePrompts, packPrompts, offlinePrompts, local.prompts),
      publicPrompts: remotePrompts,
      localCatalogPrompts: mergeById(remotePrompts, local.prompts),
      bundles: sanitizedPayload.bundles || [],
      workflows: mergeById(sanitizedPayload.workflows || [], local.workflows),
      meta: remote.meta,
      source: "remote",
    };
  }

  if (hasCache) {
    return {
      prompts: composePromptSources(cachedPrompts, packPrompts, offlinePrompts, local.prompts),
      publicPrompts: cachedPrompts,
      localCatalogPrompts: mergeById(cachedPrompts, local.prompts),
      bundles: cachedBundles,
      workflows: mergeById(cachedWorkflows, local.workflows),
      meta: cachedMeta,
      source: "cache",
    };
  }

  return {
    prompts: composePromptSources(bundledPrompts, packPrompts, offlinePrompts, local.prompts),
    publicPrompts: bundledPrompts,
    localCatalogPrompts: mergeById(bundledPrompts, local.prompts),
    bundles: bundledBundles,
    workflows: mergeById(bundledWorkflows, local.workflows),
    meta: null,
    source: "bundled",
  };
}

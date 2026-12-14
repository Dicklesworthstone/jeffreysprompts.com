import chalk from "chalk";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import {
  getForYouRecommendations,
  getRelatedRecommendations,
  type RecommendationPreferences,
  type RecommendationResult,
} from "@jeffreysprompts/core/search";
import { shouldOutputJson } from "../lib/utils";
import { loadRegistry } from "../lib/registry-loader";
import { libraryAccountFingerprint, readOfflineLibrarySnapshot, toOfflineLibraryPrompt } from "../lib/offline";
import { getAccessToken, getCredentialsPath, isExpired, loadCredentials } from "../lib/credentials";

interface RecommendOptions {
  json?: boolean;
  limit?: number | string;
  preferTags?: string;
  preferCategories?: string;
  excludeTags?: string;
  excludeCategories?: string;
}

interface RecommendOutput {
  mode: "related" | "for_you" | "featured";
  seedId?: string;
  preferences?: RecommendationPreferences;
  recommendations: Array<{
    id: string;
    title: string;
    description: string;
    category: string;
    score: number;
    reasons: string[];
  }>;
  total: number;
  warning?: string;
}

function writeJson(payload: RecommendOutput): void {
  console.log(JSON.stringify(payload, null, 2));
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ error: true, code, message, ...extra }, null, 2));
}

function parseLimit(value: RecommendOptions["limit"]): number {
  if (value === undefined) return 5;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function parseList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function buildPreferences(options: RecommendOptions): RecommendationPreferences | undefined {
  const tags = parseList(options.preferTags);
  const categories = parseList(options.preferCategories);
  const excludeTags = parseList(options.excludeTags);
  const excludeCategories = parseList(options.excludeCategories);

  if (!tags && !categories && !excludeTags && !excludeCategories) return undefined;

  return {
    tags,
    categories,
    excludeTags,
    excludeCategories,
  };
}

function fallbackFeatured(prompts: Prompt[], limit: number): RecommendationResult[] {
  const featured = prompts.filter((p) => p.featured);
  const sorted = [...featured, ...prompts.filter((p) => !p.featured)]
    .slice(0, limit);
  return sorted.map((prompt) => ({
    prompt,
    score: prompt.featured ? 1 : 0.5,
    reasons: [prompt.featured ? "Featured prompt" : "Popular in the library"],
  }));
}

interface RecommendationSession {
  accessToken: string;
  userId: string;
  account: string;
  credentialsPath: string;
  env: NodeJS.ProcessEnv;
}

function failSession(options: RecommendOptions, code: string, message: string, hint: string): never {
  if (shouldOutputJson(options)) {
    writeJsonError(code, message, { hint });
  } else {
    console.log(chalk.yellow(message));
    console.log(chalk.dim(hint));
  }
  process.exit(1);
}

function sessionChanged(options: RecommendOptions): never {
  return failSession(options, "session_changed", "The signed-in session changed while preparing recommendations.",
    "Check 'jfp whoami' and retry for the current account.");
}

function requirePremiumTier(tier: string, options: RecommendOptions): void {
  if (tier !== "premium") {
    failSession(options, "premium_required", "Recommendations require a premium subscription",
      "Visit https://pro.jeffreysprompts.com/pricing to upgrade");
  }
}

function isSelectedSession(session: RecommendationSession, env: NodeJS.ProcessEnv): boolean {
  return !env.JFP_TOKEN && getCredentialsPath(env) === session.credentialsPath
    && libraryAccountFingerprint(`user:${session.userId}`, env) === session.account;
}

async function requireSession(options: RecommendOptions, env: NodeJS.ProcessEnv): Promise<RecommendationSession> {
  // An opaque environment token has no local entitlement. Never borrow the
  // tier or saved interests of an unrelated credentials.json login.
  if (env.JFP_TOKEN) {
    failSession(options, "premium_required", "Recommendations require a stored Premium sign-in.",
      "Unset JFP_TOKEN and run 'jfp login' to use your Premium account.");
  }
  const selectedEnv = { ...env };
  const initial = await loadCredentials(selectedEnv);
  if (!initial) {
    failSession(options, "not_authenticated", "You must be logged in to get recommendations",
      "Run 'jfp login' to sign in");
  }

  // Reuse guarded token refresh, then pin the exact account and returned token.
  // A separate login during refresh must not select a different user's history.
  const token = await getAccessToken(selectedEnv);
  const current = await loadCredentials(selectedEnv);
  if (!current || current.user_id !== initial.user_id || (token && current.access_token !== token)) {
    sessionChanged(options);
  }
  if (!token || isExpired(current)) {
    failSession(options, "not_authenticated", "You must be logged in to get recommendations",
      "Run 'jfp login' to sign in");
  }
  requirePremiumTier(current.tier, options);
  const session = {
    accessToken: token,
    userId: current.user_id,
    account: libraryAccountFingerprint(`user:${current.user_id}`, selectedEnv),
    credentialsPath: getCredentialsPath(selectedEnv),
    env: selectedEnv,
  };
  if (!isSelectedSession(session, env)) sessionChanged(options);
  return session;
}

async function checkSession(session: RecommendationSession, options: RecommendOptions, env: NodeJS.ProcessEnv): Promise<void> {
  const current = await loadCredentials(session.env);
  if (!isSelectedSession(session, env) || !current
    || current.user_id !== session.userId || current.access_token !== session.accessToken) {
    sessionChanged(options);
  }
  if (isExpired(current)) {
    failSession(options, "session_expired", "The stored session expired while preparing recommendations.",
      "Run 'jfp login' and retry.");
  }
  requirePremiumTier(current.tier, options);
}

export async function recommendCommand(
  seedId: string | undefined,
  options: RecommendOptions = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const session = await requireSession(options, env);

  const limit = parseLimit(options.limit);
  if (!Number.isFinite(limit) || limit <= 0) {
    if (shouldOutputJson(options)) {
      writeJsonError("invalid_limit", "Invalid --limit value. Provide a positive number.");
    } else {
      console.error(chalk.red("Invalid --limit value. Provide a positive number."));
    }
    process.exit(1);
  }

  const clampedLimit = Math.min(limit, 50);
  if (limit > clampedLimit && !shouldOutputJson(options)) {
    console.warn(chalk.yellow(`Warning: Limit capped to ${clampedLimit} for performance.`));
  }

  // Discovery candidates are public/local prompts. Account caches supply
  // saved signals separately and must not leak private documents into results.
  const registry = await loadRegistry(session.env, { includeAccountCache: false });
  const prompts = registry.prompts;

  let mode: RecommendOutput["mode"] = "featured";
  let results: RecommendationResult[] = [];
  let warning: string | undefined;
  const preferences = buildPreferences(options);
  const hasPreferenceInput = Boolean(
    preferences?.tags?.length ||
      preferences?.categories?.length ||
      preferences?.excludeTags?.length ||
      preferences?.excludeCategories?.length
  );

  if (seedId) {
    const seed = prompts.find((prompt) => prompt.id === seedId);
    if (!seed) {
      if (shouldOutputJson(options)) {
        writeJsonError("prompt_not_found", `No prompt with id '${seedId}'`);
      } else {
        console.error(chalk.red(`No prompt with id '${seedId}'`));
      }
      process.exit(1);
    }
    mode = "related";
    results = getRelatedRecommendations(seed, prompts, { limit: clampedLimit });
    if (hasPreferenceInput) {
      warning = "Preference filters are ignored when a seed prompt is provided.";
    }
  } else {
    const snapshot = readOfflineLibrarySnapshot(session.env, session.account);
    const saved = snapshot?.account === session.account && snapshot.completeScopes.includes("saved")
      ? snapshot.prompts.filter((prompt) => prompt.sources?.includes("saved"))
      : null;
    const savedSignals = (saved ?? []).map((prompt) => ({
      prompt: toOfflineLibraryPrompt(prompt),
      kind: "save" as const,
      occurredAt: prompt.saved_at,
    }));
    if (savedSignals.length > 0 || hasPreferenceInput) {
      mode = "for_you";
      results = getForYouRecommendations({ saved: savedSignals, preferences }, prompts, {
        limit: clampedLimit,
      });
      if (hasPreferenceInput && results.length === 0 && !warning) {
        warning = "No recommendations matched your preference filters.";
      }
    } else {
      mode = "featured";
      results = fallbackFeatured(prompts, clampedLimit);
      warning = saved !== null
        ? "No saved prompts found. Showing featured prompts instead."
        : "Run 'jfp sync' to enable personalized recommendations.";
    }
  }

  // A login/logout, token replacement, expiry, or downgrade during registry
  // loading must not publish recommendations derived from the previous session.
  await checkSession(session, options, env);

  if (shouldOutputJson(options)) {
    writeJson({
      mode,
      seedId,
      ...(preferences ? { preferences } : {}),
      recommendations: results.map((item) => ({
        id: item.prompt.id,
        title: item.prompt.title,
        description: item.prompt.description,
        category: item.prompt.category,
        score: item.score,
        reasons: item.reasons,
      })),
      total: results.length,
      ...(warning ? { warning } : {}),
    });
    return;
  }

  if (warning) {
    console.log(chalk.yellow(warning));
    console.log();
  }

  const heading =
    mode === "related"
      ? `Recommendations related to "${seedId}":`
      : mode === "for_you"
        ? "Recommendations for you:"
        : "Featured recommendations:";

  console.log(chalk.bold.cyan(`${heading}\n`));

  if (results.length === 0) {
    console.log(chalk.yellow("No recommendations available."));
    return;
  }

  for (const result of results) {
    const prompt = result.prompt;
    console.log(`${chalk.cyan.bold(prompt.title)} ${chalk.dim(`(${prompt.id})`)}`);
    console.log(`${chalk.green(prompt.category)} • ${prompt.description}`);
    if (result.reasons.length) {
      console.log(chalk.dim(`Reason: ${result.reasons.join("; ")}`));
    }
    console.log();
  }
}

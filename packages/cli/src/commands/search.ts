/**
 * Search Command
 *
 * Search prompts with optional personal prompts integration for authenticated users.
 *
 * Flags:
 * - --mine: Search only personal prompts (requires auth)
 * - --saved: Search only saved prompts (requires auth)
 * - --all: Search everything (public + personal, default for premium users)
 * - --local: Search cached, local, and bundled prompts without network access
 */

import { searchPrompts, buildScorerIndex, type ScorerIndex } from "@jeffreysprompts/core/search";
import { type Prompt } from "@jeffreysprompts/core/prompts";
import chalk from "chalk";
import { shouldOutputJson, writeJsonStdout } from "../lib/utils";
import { apiClient, isAuthError, isPermissionError } from "../lib/api-client";
import { isLoggedIn, loadCredentials } from "../lib/credentials";
import {
  hasOfflineLibrary,
  toOfflineLibraryPrompt,
  readOfflineLibrary,
} from "../lib/offline";
import { loadRegistry } from "../lib/registry-loader";

function writeJson(payload: Record<string, unknown>, pretty = false): Promise<void> {
  return writeJsonStdout(payload, pretty);
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): Promise<void> {
  return writeJson({ error: true, code, message, ...extra });
}

interface SearchOptions {
  json?: boolean;
  limit?: string | number;
  mine?: boolean;
  saved?: boolean;
  all?: boolean;
  local?: boolean;
}

interface PersonalPromptResult {
  id: string;
  title: string;
  description: string;
  category: string;
  tags: string[];
  source: "mine" | "saved" | "collection";
  score: number;
}

interface MergedSearchResult {
  id: string;
  title: string;
  description: string;
  category: string;
  tags: string[];
  score: number;
  source: "local" | "mine" | "saved" | "collection";
  matchedFields?: string[];
}

/**
 * Search local registry
 */
function searchLocal(
  query: string,
  limit: number,
  scorerIndex: ScorerIndex,
  promptsMap: Map<string, Prompt>
): MergedSearchResult[] {
  const results = searchPrompts(query, { limit, scorerIndex, promptsMap });
  return results.map((r) => ({
    id: r.prompt.id,
    title: r.prompt.title,
    description: r.prompt.description,
    category: r.prompt.category,
    tags: r.prompt.tags,
    score: r.score,
    source: "local" as const,
    matchedFields: r.matchedFields,
  }));
}

/**
 * Search the offline library cache
 */
function searchOffline(query: string, limit: number): MergedSearchResult[] {
  const offlineLib = readOfflineLibrary();
  const prompts: Prompt[] = offlineLib.map(toOfflineLibraryPrompt);

  const promptsMap = new Map(prompts.map((p) => [p.id, p]));
  const scorerIndex = buildScorerIndex(prompts);
  const results = searchPrompts(query, { limit, scorerIndex, promptsMap });

  return results.map((r) => ({
    id: r.prompt.id,
    title: r.prompt.title,
    description: r.prompt.description,
    category: r.prompt.category,
    tags: r.prompt.tags,
    score: r.score,
    source: "saved" as const,
    matchedFields: r.matchedFields,
  }));
}

/**
 * Check if error looks like a network error
 */
function isNetworkError(error: string | undefined, status?: number): boolean {
  if (status === 0) return true;
  if (!error) return false;
  const errorLower = error.toLowerCase();
  return (
    errorLower.includes("network") ||
    errorLower.includes("fetch") ||
    errorLower.includes("econnrefused") ||
    errorLower.includes("timeout") ||
    errorLower.includes("timed out") ||
    errorLower.includes("enotfound")
  );
}

/**
 * Search personal prompts via API
 */
async function searchPersonal(
  query: string,
  scopes: { mine: boolean; saved: boolean; all: boolean },
  limit: number
): Promise<{ results: MergedSearchResult[]; error?: string; offline?: boolean }> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const queryString = `?${params.toString()}`;
  const allowOffline = scopes.saved || scopes.all;

  const resolveSource = (
    raw: string | undefined,
    fallback: "mine" | "saved"
  ): "mine" | "saved" | "collection" => {
    if (raw === "mine" || raw === "saved" || raw === "collection") return raw;
    return fallback;
  };

  const fetchResults = async (
    endpoint: string,
    fallbackSource: "mine" | "saved"
  ): Promise<{ results: MergedSearchResult[]; error?: string; offline?: boolean }> => {
    const response = await apiClient.get<unknown>(`${endpoint}${queryString}`);

    if (response.ok) {
      const data = response.data as { results?: PersonalPromptResult[] };
      const results = (data.results ?? []).map((r) => ({
        id: r.id,
        title: r.title,
        description: r.description,
        category: r.category,
        tags: r.tags,
        score: r.score,
        source: resolveSource(r.source, fallbackSource),
        matchedFields: [], // API might not return this yet
      }));
      return { results };
    }

    if (isAuthError(response)) {
      return { results: [], error: "auth_expired" };
    }

    if (isPermissionError(response)) {
      return { results: [], error: "premium_required" };
    }

    if (allowOffline && isNetworkError(response.error, response.status) && hasOfflineLibrary()) {
      return {
        results: searchOffline(query, limit),
        offline: true,
        error: "Network unavailable",
      };
    }

    return {
      results: [],
      error: response.error || `API Error: ${response.status}`,
    };
  };

  // All/combined search: query both known endpoints and merge
  if (scopes.all || (scopes.mine && scopes.saved)) {
    const [mineResults, savedResults] = await Promise.all([
      fetchResults("/cli/search/mine", "mine"),
      fetchResults("/cli/search/saved", "saved"),
    ]);

    return {
      results: [...mineResults.results, ...savedResults.results],
      error: mineResults.error ?? savedResults.error,
      offline: mineResults.offline || savedResults.offline,
    };
  }

  if (scopes.mine) {
    return fetchResults("/cli/search/mine", "mine");
  }

  return fetchResults("/cli/search/saved", "saved");
}

function mergeResults(
  local: MergedSearchResult[],
  personal: MergedSearchResult[],
  limit: number
): MergedSearchResult[] {
  // Use a map to store the best result for each ID, prioritizing by score
  const bestResults = new Map<string, MergedSearchResult>();

  for (const item of [...personal, ...local]) {
    const existing = bestResults.get(item.id);
    if (!existing || item.score > existing.score) {
      bestResults.set(item.id, item);
    }
  }

  // Convert map back to array and sort by score
  const unique = Array.from(bestResults.values());
  unique.sort((a, b) => b.score - a.score);

  return unique.slice(0, limit);
}

export async function searchCommand(query: string, options: SearchOptions): Promise<void> {
  const limit = options.limit !== undefined ? Number(options.limit) : 10;
  if (!Number.isFinite(limit) || limit <= 0) {
    if (shouldOutputJson(options)) {
      await writeJsonError("invalid_limit", "Invalid --limit value. Provide a positive number.");
    } else {
      console.error(chalk.red("Invalid --limit value. Provide a positive number."));
    }
    process.exit(1);
  }

  const searchMine = options.mine === true;
  const searchSaved = options.saved === true;
  const wantsLocalOnly = options.local === true;
  const searchAllExplicit = options.all === true;

  if (wantsLocalOnly && (searchMine || searchSaved || searchAllExplicit)) {
    const message = "--local cannot be combined with --mine, --saved, or --all.";
    if (shouldOutputJson(options)) {
      await writeJsonError("invalid_scope", message);
    } else {
      console.error(chalk.red(message));
    }
    process.exit(1);
  }

  // Explicit local search must not refresh credentials or registry caches.
  const registry = await loadRegistry(process.env, { offline: wantsLocalOnly });
  const prompts = registry.prompts;
  
  // Build lookup map and search index
  const promptsMap = new Map(prompts.map((p) => [p.id, p]));
  const searchIndex = buildScorerIndex(prompts);

  const loggedIn = wantsLocalOnly ? false : await isLoggedIn();
  const creds = loggedIn ? await loadCredentials() : null;
  const hasEnvToken = Boolean(process.env.JFP_TOKEN);
  const isPremium = creds?.tier === "premium";
  const canAttemptPersonalSearch = isPremium || hasEnvToken;

  // Determine search mode
  const searchAll = searchAllExplicit || (isPremium && !searchMine && !searchSaved && !wantsLocalOnly);

  // If user requests personal search without being logged in
  if ((searchMine || searchSaved || searchAllExplicit) && !loggedIn) {
    if (shouldOutputJson(options)) {
      await writeJsonError("not_authenticated", "You must be logged in to search personal prompts", {
        hint: "Run 'jfp login' to sign in",
      });
    } else {
      console.log(chalk.yellow("You must be logged in to search personal prompts"));
      console.log(chalk.dim("Run 'jfp login' to sign in to JeffreysPrompts Premium"));
    }
    process.exit(1);
  }

  // If user requests personal search without premium tier
  if ((searchMine || searchSaved || searchAllExplicit) && loggedIn && !canAttemptPersonalSearch) {
    if (shouldOutputJson(options)) {
      await writeJsonError("premium_required", "Personal prompt search requires a premium subscription", {
        hint: "Visit https://pro.jeffreysprompts.com/pricing to upgrade",
      });
    } else {
      console.log(chalk.yellow("Personal prompt search requires a premium subscription"));
      console.log(chalk.dim("Visit https://pro.jeffreysprompts.com/pricing to upgrade"));
    }
    process.exit(1);
  }

  // Determine what to search
  const shouldSearchLocal =
    wantsLocalOnly || searchAll || (!searchMine && !searchSaved && !searchAll);
  const shouldSearchPersonal =
    canAttemptPersonalSearch && (searchMine || searchSaved || searchAll) && !wantsLocalOnly;

  let localResults: MergedSearchResult[] = [];
  let personalResults: MergedSearchResult[] = [];
  let personalError: string | undefined;
  let isOfflineMode = false;

  // Search local registry
  if (shouldSearchLocal) {
    localResults = searchLocal(query, limit * 2, searchIndex, promptsMap); // Get more for merging
  }

  // Search personal prompts if applicable
  if (shouldSearchPersonal) {
    const { results, error, offline } = await searchPersonal(
      query,
      {
        mine: searchMine || searchAll,
        saved: searchSaved || searchAll,
        all: searchAll,
      },
      limit * 2
    );
    personalResults = results;
    personalError = error;
    isOfflineMode = offline === true;
  }

  const authExpired = personalError === "auth_expired";
  const premiumDenied = personalError === "premium_required";
  if (authExpired && (searchMine || searchSaved || searchAllExplicit)) {
    if (shouldOutputJson(options)) {
      await writeJsonError("not_authenticated", "Session expired. Please run 'jfp login' again.");
    } else {
      console.log(chalk.yellow("Session expired. Please run 'jfp login' again."));
    }
    process.exit(1);
  }

  if (premiumDenied && (searchMine || searchSaved || searchAllExplicit)) {
    if (shouldOutputJson(options)) {
      await writeJsonError("premium_required", "Personal prompt search requires a premium subscription", {
        hint: "Visit https://pro.jeffreysprompts.com/pricing to upgrade",
      });
    } else {
      console.log(chalk.yellow("Personal prompt search requires a premium subscription"));
      console.log(chalk.dim("Visit https://pro.jeffreysprompts.com/pricing to upgrade"));
    }
    process.exit(1);
  }

  // Merge results
  const results = mergeResults(localResults, personalResults, limit);

  // Output results
  if (shouldOutputJson(options)) {
    const output: {
      results: MergedSearchResult[];
      query: string;
      authenticated: boolean;
      offline?: boolean;
      warning?: string;
    } = {
      results,
      query,
      authenticated: loggedIn,
    };

    if (isOfflineMode) {
      output.offline = true;
      output.warning = personalError;
    } else if (personalError && !authExpired && !premiumDenied) {
      output.warning = `Personal search failed: ${personalError}`;
    }
    if (authExpired) {
      output.warning = "Personal search unavailable (session expired). Showing local results only.";
    }
    if (premiumDenied) {
      output.warning = "Personal search unavailable (premium required). Showing local results only.";
    }

    await writeJson(output, true);
    return;
  }

  // Human-readable output
  if (isOfflineMode) {
    console.log(chalk.cyan(`📡 Offline mode: ${personalError}\n`));
  } else if (authExpired) {
    console.log(chalk.yellow("Warning: Personal search unavailable (session expired). Showing local results only.\n"));
  } else if (personalError) {
    console.log(chalk.yellow(`Warning: Personal search unavailable (${personalError})\n`));
  }

  if (results.length === 0) {
    console.log(chalk.yellow("No prompts found."));
    return;
  }

  const sourceLabel = (source: string) => {
    switch (source) {
      case "mine":
        return chalk.magenta("[personal]");
      case "saved":
        return chalk.blue("[saved]");
      case "collection":
        return chalk.green("[collection]");
      default:
        return "";
    }
  };

  console.log(chalk.bold(`Found ${results.length} matches for "${query}":\n`));

  for (const result of results) {
    const label = result.source !== "local" ? ` ${sourceLabel(result.source)}` : "";
    console.log(`${chalk.cyan.bold(result.title)} ${chalk.dim(`(${result.id})`)}${label}`);
    console.log(`${chalk.green(result.category)} • ${result.description}`);
    console.log(chalk.dim(`Match score: ${result.score.toFixed(2)}`));
    if (result.matchedFields && result.matchedFields.length > 0) {
      console.log(chalk.dim(`Matched: ${result.matchedFields.join(", ")}`));
    }
    console.log();
  }

  if (!loggedIn && !wantsLocalOnly) {
    console.log(chalk.dim("Tip: Log in with 'jfp login' to search your personal prompts too"));
  }
}

/**
 * Search cached/local prompts or an authenticated, source-aware account library.
 * --local never refreshes credentials or reaches the network.
 */
import { searchPrompts, buildScorerIndex, type ScorerIndex, type SearchOptions as CoreSearchOptions } from "@jeffreysprompts/core/search";
import { type Prompt } from "@jeffreysprompts/core/prompts";
import chalk from "chalk";
import { shouldOutputJson, writeJsonStdout } from "../lib/utils";
import { getSession, loadCredentials } from "../lib/credentials";
import { toOfflineLibraryPrompt, libraryPromptSource, type LibrarySource, type SyncedPrompt } from "../lib/offline";
import { loadRegistry, type LoadedRegistry } from "../lib/registry-loader";
import { loadDiscoveryLibrary, PremiumLibraryError } from "../lib/premium-library";

function writeJson(payload: Record<string, unknown>, pretty = false): Promise<void> {
  return writeJsonStdout(payload, pretty);
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): Promise<void> {
  return writeJson({ error: true, code, message, ...extra });
}

interface SearchOptions {
  json?: boolean;
  limit?: string | number;
  category?: string;
  tag?: string | string[];
  mine?: boolean;
  saved?: boolean;
  all?: boolean;
  local?: boolean;
  offline?: boolean;
}

type SearchFilters = Pick<CoreSearchOptions, "category" | "tags">;

interface MergedSearchResult {
  id: string;
  title: string;
  description: string;
  category: string;
  tags: string[];
  score: number;
  source: "local" | LibrarySource;
  sources?: LibrarySource[];
  promptSource?: ReturnType<typeof libraryPromptSource>;
  matchedFields?: string[];
}

function searchLocal(
  query: string,
  limit: number,
  scorerIndex: ScorerIndex,
  promptsMap: Map<string, Prompt>,
  filters: SearchFilters
): MergedSearchResult[] {
  return searchPrompts(query, { ...filters, limit, scorerIndex, promptsMap }).map((result) => ({
    id: result.prompt.id,
    title: result.prompt.title,
    description: result.prompt.description,
    category: result.prompt.category,
    tags: result.prompt.tags,
    score: result.score,
    source: "local" as const,
    matchedFields: result.matchedFields,
  }));
}

function searchLibrary(query: string, records: SyncedPrompt[], scopes: LibrarySource[], limit: number, filters: SearchFilters, offline: boolean): MergedSearchResult[] {
  const eligible = records.filter((prompt) => scopes.some((scope) => prompt.sources?.includes(scope)));
  const prompts = eligible.map(toOfflineLibraryPrompt);
  const memberships = new Map(eligible.map((prompt) => [prompt.id, prompt.sources!]));
  const origins = new Map(eligible.map((prompt) => [prompt.id, libraryPromptSource(prompt, offline)]));
  return searchLocal(query, limit, buildScorerIndex(prompts), new Map(prompts.map((prompt) => [prompt.id, prompt])), filters)
    .map((result) => {
      const sources = memberships.get(result.id)!;
      const source = scopes.includes("mine") && sources.includes("mine") ? "mine"
        : scopes.includes("saved") && sources.includes("saved") ? "saved" : "pack";
      return { ...result, source, sources, promptSource: origins.get(result.id) };
    });
}

interface PersonalSearchResult {
  results: MergedSearchResult[];
  code?: string;
  message?: string;
  offline?: boolean;
  checkAccess?: () => Promise<void>;
}

async function searchPersonal(
  query: string,
  scopes: LibrarySource[],
  registry: LoadedRegistry,
  limit: number,
  filters: SearchFilters,
  offline: boolean,
): Promise<PersonalSearchResult> {
  try {
    const library = await loadDiscoveryLibrary(scopes, registry, offline);
    return {
      results: searchLibrary(query, library.prompts, scopes, limit, filters, library.offline),
      offline: library.offline,
      checkAccess: library.checkAccess,
      ...(library.offline && !offline ? { message: "Network unavailable; searching your complete synced library." } : {}),
    };
  } catch (err) {
    const error = err instanceof PremiumLibraryError ? err : null;
    if (error?.status === 401) {
      return { results: [], code: "not_authenticated", message: "Session expired. Please run 'jfp login' again." };
    }
    if (error?.status === 403) {
      return { results: [], code: "premium_required", message: "Personal prompt search requires a premium subscription" };
    }
    return {
      results: [], code: error?.code ?? "api_error",
      message: err instanceof Error ? err.message : "Failed to search your library",
    };
  }
}

function mergeResults(local: MergedSearchResult[], personal: MergedSearchResult[], limit: number): MergedSearchResult[] {
  const merged = new Map(local.map((result) => [result.id, result]));
  for (const result of personal) {
    const previous = merged.get(result.id);
    // Current account membership must survive a duplicate hit in the local cache.
    merged.set(result.id, { ...result, score: Math.max(previous?.score ?? 0, result.score) });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export async function searchCommand(query: string, options: SearchOptions): Promise<void> {
  // Match list/MCP semantics: category AND any of the comma-separated tags.
  // Pass filters into the scorer so excluded hits never consume the result limit.
  const filters: SearchFilters = {
    category: options.category,
    tags: (Array.isArray(options.tag) ? options.tag : [options.tag])
      .flatMap((tag) => tag?.split(",") ?? []).map((tag) => tag.trim()).filter(Boolean),
  };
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
  if (wantsLocalOnly && (searchMine || searchSaved || searchAllExplicit || options.offline)) {
    const message = "--local cannot be combined with --mine, --saved, --all, or --offline.";
    if (shouldOutputJson(options)) await writeJsonError("invalid_scope", message);
    else console.error(chalk.red(message));
    process.exit(1);
  }

  const offline = options.offline === true;
  const session = offline || wantsLocalOnly ? null : await getSession();
  const loggedIn = Boolean(session?.token);
  const registry = await loadRegistry(process.env, { offline: wantsLocalOnly || offline, includeAccountCache: !loggedIn && !offline, includeDeviceHistory: wantsLocalOnly });
  const creds = loggedIn && !process.env.JFP_TOKEN ? await loadCredentials() : null;
  const isPremium = creds?.tier === "premium";
  const canAttemptPersonalSearch = isPremium || Boolean(process.env.JFP_TOKEN);
  const searchAll = searchAllExplicit || (isPremium && !searchMine && !searchSaved && !wantsLocalOnly);
  const explicitPersonal = searchMine || searchSaved || searchAllExplicit;
  if (explicitPersonal && !loggedIn && !offline) {
    if (shouldOutputJson(options)) {
      await writeJsonError("not_authenticated", session?.problem ?? "You must be logged in to search personal prompts", { hint: "Run 'jfp login' to sign in" });
    } else if (session?.problem) {
      console.log(chalk.yellow(session.problem));
    } else {
      console.log(chalk.yellow("You must be logged in to search personal prompts"));
      console.log(chalk.dim("Run 'jfp login' to sign in to JeffreysPrompts Premium"));
    }
    process.exit(1);
  }
  if (explicitPersonal && loggedIn && !canAttemptPersonalSearch) {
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

  const shouldSearchLocal = wantsLocalOnly || searchAll || (!searchMine && !searchSaved);
  const shouldSearchPersonal = (canAttemptPersonalSearch || offline) && (searchMine || searchSaved || searchAll) && !wantsLocalOnly;
  const local = shouldSearchLocal
    ? searchLocal(query, limit * 2, buildScorerIndex(registry.prompts), new Map(registry.prompts.map((prompt) => [prompt.id, prompt])), filters)
    : [];
  let personal: PersonalSearchResult = { results: [] };
  if (shouldSearchPersonal) {
    const scopes: LibrarySource[] = searchAll ? ["mine", "saved", "pack"]
      : searchMine && searchSaved ? ["mine", "saved"] : searchMine ? ["mine"] : ["saved"];
    personal = await searchPersonal(query, scopes, registry, limit * 2, filters, offline);
  }
  if (personal.code && explicitPersonal) {
    if (shouldOutputJson(options)) await writeJsonError(personal.code, personal.message || "Personal search failed");
    else console.error(chalk.yellow(personal.message || "Personal search failed"));
    process.exit(1);
  }

  try {
    await personal.checkAccess?.();
  } catch (error) {
    const code = error instanceof PremiumLibraryError ? error.code : "api_error";
    const message = error instanceof Error ? error.message : "The account library could not be confirmed.";
    if (shouldOutputJson(options)) await writeJsonError(code, message);
    else console.error(chalk.yellow(message));
    process.exit(1);
  }
  const results = mergeResults(local, personal.results, limit);
  const missingAccount = session?.problem && `Prompts from your account may be missing here. ${session.problem}`;
  if (shouldOutputJson(options)) {
    const warning = personal.message ?? missingAccount;
    await writeJson({
      results, query, authenticated: loggedIn,
      ...((offline || personal.offline) ? { offline: true } : {}),
      ...(warning ? { warning } : {}),
    }, true);
    return;
  }
  if (personal.offline && personal.message) console.log(chalk.cyan(`📡 Offline mode: ${personal.message}\n`));
  else if (personal.message) console.log(chalk.yellow(`Warning: ${personal.message}\n`));
  if (!results.length) {
    console.log(chalk.yellow("No prompts found."));
    if (missingAccount) console.log(chalk.yellow(missingAccount));
    return;
  }
  const sourceLabel = (source: string) => source === "mine" ? chalk.magenta("[personal]")
    : source === "saved" ? chalk.blue("[saved]") : source === "pack" ? chalk.green("[pack]") : "";
  console.log(chalk.bold(`Found ${results.length} matches for "${query}":\n`));
  for (const result of results) {
    const label = result.source !== "local" ? ` ${sourceLabel(result.source)}` : "";
    console.log(`${chalk.cyan.bold(result.title)} ${chalk.dim(`(${result.id})`)}${label}`);
    console.log(`${chalk.green(result.category)} • ${result.description}`);
    console.log(chalk.dim(`Match score: ${result.score.toFixed(2)}`));
    if (result.matchedFields?.length) console.log(chalk.dim(`Matched: ${result.matchedFields.join(", ")}`));
    if (result.promptSource) console.log(chalk.dim(`Open: jfp show ${result.id} --prompt-source ${result.promptSource}`));
    console.log();
  }
  if (missingAccount) {
    console.log(chalk.yellow(missingAccount));
  } else if (!loggedIn && !wantsLocalOnly && !offline) {
    console.log(chalk.dim("Tip: Log in with 'jfp login' to search your personal prompts too"));
  }
}

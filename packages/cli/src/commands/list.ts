import { type Prompt } from "@jeffreysprompts/core/prompts";
import Table from "cli-table3";
import chalk from "chalk";
import { isLoggedIn } from "../lib/credentials";
import { shouldOutputJson, writeStdout } from "../lib/utils";
import { loadRegistry } from "../lib/registry-loader";
import { loadPremiumLibrary, PremiumLibraryError } from "../lib/premium-library";
import {
  toOfflineLibraryPrompt,
  readOfflineScopes,
  readSyncMeta,
  getLibraryAccount,
  formatSyncAge,
  type LibrarySource,
} from "../lib/offline";

interface ListOptions {
  category?: string;
  tag?: string;
  json?: boolean;
  mine?: boolean;
  saved?: boolean;
}

function writeJson(payload: Record<string, unknown>): Promise<void> {
  return writeStdout(JSON.stringify(payload) + "\n");
}

function writeJsonError(code: string, message: string): Promise<void> {
  return writeJson({ error: true, code, message });
}

function applyFilters(results: Prompt[], options: ListOptions): Prompt[] {
  let filtered = results;
  if (options.category) filtered = filtered.filter((prompt) => prompt.category === options.category);
  if (options.tag) {
    const requestedTags = options.tag.split(",").map((tag) => tag.trim()).filter(Boolean);
    if (requestedTags.length > 0) {
      filtered = filtered.filter((prompt) => prompt.tags.some((tag) => requestedTags.includes(tag)));
    }
  }
  return filtered;
}

interface FetchResult {
  prompts: Prompt[];
  offline?: boolean;
  offlineAge?: string;
  warning?: string;
}

async function fetchPromptList(
  scopes: LibrarySource[],
  registry: Prompt[],
  options: ListOptions,
  allowFailure: boolean
): Promise<FetchResult> {
  let failure: unknown;
  try {
    const prompts = await loadPremiumLibrary({
      scope: scopes.length > 1 ? "all" : scopes[0] === "saved" ? "saved" : "mine",
      registry,
    });
    return {
      prompts: prompts.filter((prompt) => scopes.some((scope) => prompt.sources?.includes(scope)))
        .map((prompt) => ({ ...toOfflineLibraryPrompt(prompt), sources: prompt.sources })),
    };
  } catch (err) {
    failure = err;
  }

  const error = failure instanceof PremiumLibraryError ? failure : null;
  let message = failure instanceof Error ? failure.message : "Failed to load your library";
  let code = error?.status === 401 ? "not_authenticated"
    : error?.status === 403 ? "premium_required"
    : error?.code === "invalid_response" ? "invalid_response" : "api_error";
  if (error?.status === 0 || (error?.status ?? 0) >= 500) {
    const cached = await readOfflineScopes(scopes);
    if (cached !== null) {
      return {
        prompts: cached.map((prompt) => ({ ...toOfflineLibraryPrompt(prompt), sources: prompt.sources })),
        offline: true,
        offlineAge: formatSyncAge(readSyncMeta(process.env, await getLibraryAccount())?.lastSync),
      };
    }
    code = "offline_scope_unavailable";
    message = "No complete offline snapshot exists for this scope and account. Run 'jfp sync' online, or use 'jfp search --local' to search cached content.";
  }
  if (allowFailure) return { prompts: [], warning: message };

  // Output errors must propagate rather than being mistaken for API failures.
  if (shouldOutputJson(options)) {
    await writeJsonError(code, message);
  } else {
    console.error(chalk.yellow(message));
  }
  process.exit(1);
}

export async function listCommand(options: ListOptions) {
  const loggedIn = await isLoggedIn();
  const registry = await loadRegistry(process.env, { includeAccountCache: !loggedIn });
  let results = registry.prompts;
  const wantsMine = options.mine === true;
  const wantsSaved = options.saved === true;
  if ((wantsMine || wantsSaved) && !loggedIn) {
    if (shouldOutputJson(options)) {
      await writeJsonError("not_authenticated", "You must be logged in to list personal prompts");
    } else {
      console.log(chalk.yellow("You must be logged in to list personal prompts."));
      console.log(chalk.dim("Run 'jfp login' to sign in."));
    }
    process.exit(1);
  }

  let fetched: FetchResult | undefined;
  if (loggedIn) {
    const scopes: LibrarySource[] = wantsMine && wantsSaved ? ["mine", "saved"] : wantsSaved ? ["saved"] : ["mine"];
    fetched = await fetchPromptList(scopes, registry.prompts, options, !wantsMine && !wantsSaved);
    if (wantsMine || wantsSaved) {
      results = fetched.prompts;
    } else {
      results = [...new Map([...results, ...fetched.prompts].map((prompt) => [prompt.id, prompt])).values()];
    }
  }
  results = applyFilters(results, options);

  if (shouldOutputJson(options)) {
    await writeJson({
      prompts: results,
      count: results.length,
      ...(fetched?.offline ? { offline: true, offlineAge: fetched.offlineAge } : {}),
      ...(fetched?.warning ? { warning: fetched.warning } : {}),
    });
    return;
  }
  if (fetched?.offline) console.log(chalk.cyan(`📡 Offline mode (synced ${fetched.offlineAge})`));
  if (fetched?.warning) console.log(chalk.yellow(`Warning: ${fetched.warning}`));
  const table = new Table({
    head: ["ID", "Title", "Category", "Tags"],
    style: { head: ["cyan"] },
  });
  for (const prompt of results) {
    table.push([prompt.id, prompt.title, chalk.green(prompt.category), prompt.tags.slice(0, 3).join(", ")]);
  }
  console.log(table.toString());
  console.log(chalk.dim(`\nFound ${results.length} prompts`));
}

import { type Prompt } from "@jeffreysprompts/core/prompts";
import Table from "cli-table3";
import chalk from "chalk";
import { getSession } from "../lib/credentials";
import { shouldOutputJson, writeStdout } from "../lib/utils";
import { loadRegistry, type LoadedRegistry } from "../lib/registry-loader";
import { loadDiscoveryLibrary, PremiumLibraryError } from "../lib/premium-library";
import {
  toOfflineLibraryPrompt,
  formatSyncAge,
  libraryPromptSource,
  type BookmarkDetails,
  type LibrarySource,
} from "../lib/offline";

interface ListOptions {
  category?: string;
  tag?: string;
  json?: boolean;
  mine?: boolean;
  saved?: boolean;
  offline?: boolean;
}

function writeJson(payload: Record<string, unknown>): Promise<void> {
  return writeStdout(JSON.stringify(payload) + "\n");
}

function writeJsonError(code: string, message: string): Promise<void> {
  return writeJson({ error: true, code, message });
}

type ListedPrompt = Prompt & { bookmark?: BookmarkDetails; promptSource?: ReturnType<typeof libraryPromptSource> };

function applyFilters(results: ListedPrompt[], options: ListOptions): ListedPrompt[] {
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
  prompts: ListedPrompt[];
  offline?: boolean;
  offlineAge?: string;
  warning?: string;
  checkAccess?: () => Promise<void>;
}

async function fetchPromptList(
  scopes: LibrarySource[],
  registry: LoadedRegistry,
  options: ListOptions,
  allowFailure: boolean
): Promise<FetchResult> {
  let failure: unknown;
  try {
    const { prompts, offline, lastSync, checkAccess } = await loadDiscoveryLibrary(scopes, registry, options.offline === true);
    return {
      prompts: prompts.map((prompt) => ({ ...toOfflineLibraryPrompt(prompt), sources: prompt.sources,
        bookmark: prompt.bookmark, promptSource: libraryPromptSource(prompt, offline) })),
      offline,
      offlineAge: offline ? formatSyncAge(lastSync) : undefined,
      checkAccess,
    };
  } catch (err) {
    failure = err;
  }

  const error = failure instanceof PremiumLibraryError ? failure : null;
  const message = failure instanceof Error ? failure.message : "Failed to load your library";
  const code = error?.status === 401 ? "not_authenticated"
    : error?.status === 403 ? "premium_required" : error?.code ?? "api_error";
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
  const session = options.offline ? null : await getSession();
  const loggedIn = Boolean(session?.token);
  const registry = await loadRegistry(process.env, { offline: options.offline, includeAccountCache: !loggedIn && !options.offline });
  let results: ListedPrompt[] = registry.prompts;
  const wantsMine = options.mine === true;
  const wantsSaved = options.saved === true;
  if ((wantsMine || wantsSaved) && !loggedIn && !options.offline) {
    if (shouldOutputJson(options)) {
      await writeJsonError("not_authenticated", session?.problem ?? "You must be logged in to list personal prompts");
    } else if (session?.problem) {
      console.log(chalk.yellow(session.problem));
    } else {
      console.log(chalk.yellow("You must be logged in to list personal prompts."));
      console.log(chalk.dim("Run 'jfp login' to sign in."));
    }
    process.exit(1);
  }

  let fetched: FetchResult | undefined;
  if (loggedIn || (options.offline && (wantsMine || wantsSaved))) {
    const scopes: LibrarySource[] = wantsMine && wantsSaved ? ["mine", "saved"] : wantsSaved ? ["saved"] : ["mine"];
    fetched = await fetchPromptList(scopes, registry, options, !wantsMine && !wantsSaved);
    if (wantsMine || wantsSaved) {
      results = fetched.prompts;
    } else {
      results = [...new Map([...results, ...fetched.prompts].map((prompt) => [prompt.id, prompt])).values()];
    }
  }
  results = applyFilters(results, options);
  try {
    await fetched?.checkAccess?.();
  } catch (error) {
    const code = error instanceof PremiumLibraryError ? error.code : "api_error";
    const message = error instanceof Error ? error.message : "The account library could not be confirmed.";
    if (shouldOutputJson(options)) await writeJsonError(code, message);
    else console.error(chalk.yellow(message));
    process.exit(1);
  }

  const missingAccount = session?.problem && `Prompts from your account may be missing here. ${session.problem}`;
  const warning = fetched?.warning ?? missingAccount;
  if (shouldOutputJson(options)) {
    await writeJson({
      prompts: results,
      count: results.length,
      ...((options.offline || fetched?.offline) ? { offline: true, offlineAge: fetched?.offlineAge } : {}),
      ...(warning ? { warning } : {}),
    });
    return;
  }
  if (fetched?.offline) console.log(chalk.cyan(`📡 Offline mode (synced ${fetched.offlineAge})`));
  if (fetched?.warning) console.log(chalk.yellow(`Warning: ${fetched.warning}`));
  const table = new Table({
    head: ["ID", "Title", "Category", "Tags", ...(fetched ? ["Prompt source"] : []), ...(wantsSaved ? ["Bookmark labels", "My rating"] : [])],
    style: { head: ["cyan"] },
  });
  for (const prompt of results) {
    table.push([prompt.id, prompt.title, chalk.green(prompt.category), prompt.tags.slice(0, 3).join(", "),
      ...(fetched ? [prompt.promptSource ?? ""] : []),
      ...(wantsSaved ? [prompt.bookmark?.tags?.join(", ") ?? "", prompt.bookmark?.personalRating?.toString() ?? ""] : [])]);
  }
  console.log(table.toString());
  console.log(chalk.dim(`\nFound ${results.length} prompts`));
  if (missingAccount) console.log(chalk.yellow(missingAccount));
  if (fetched) console.log(chalk.dim("Pass a listed source as --prompt-source <source> to show, render, copy, or export the selected document."));
}

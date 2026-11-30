/**
 * Save Command
 *
 * Saves a prompt to the user's premium account.
 * Requires authentication and premium subscription.
 */

import chalk from "chalk";
import {
  ApiClient,
  type ApiResponse,
  isAuthError,
  isPermissionError,
  isNotFoundError,
} from "../lib/api-client";
import { isLoggedIn, getCurrentUser } from "../lib/credentials";
import { shouldOutputJson, atomicWriteFileSync } from "../lib/utils";
import { resolvePromptById } from "../lib/prompt-resolution";
import {
  readOfflineLibrarySnapshot,
  writeOfflineLibrarySnapshot,
  getLibraryAccount,
  getMetaPath,
  readSyncMeta,
  acquireSyncLock,
  releaseSyncLock,
  type SyncedPrompt,
  type SyncMeta,
} from "../lib/offline";

export interface SaveOptions {
  json?: boolean;
}

interface SaveResponse {
  id: string;
  promptId: string;
  savedAt: string;
}

interface SaveErrorResponse {
  error: string;
  code?: string;
}

function writeJson(payload: Record<string, unknown>): void {
  console.log(JSON.stringify(payload));
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  writeJson({ error: true, code, message, ...extra });
}

function updateOfflineLibrary(prompt: SyncedPrompt, account: string): void {
  const previous = readOfflineLibrarySnapshot(process.env, account);
  const snapshot = previous?.account === account ? previous : {
    schemaVersion: 2 as const,
    prompts: (previous?.prompts ?? []).map((cached) => {
      const unscoped = { ...cached };
      delete unscoped.sources;
      return unscoped;
    }),
    completeScopes: [],
    lastSync: null,
    account,
  };
  const existingPrompts = snapshot.prompts;
  const index = existingPrompts.findIndex((p) => p.id === prompt.id);
  const newPrompts = [...existingPrompts];
  const savedPrompt: SyncedPrompt = {
    ...prompt,
    sources: [...new Set([...(existingPrompts[index]?.sources ?? []), "saved" as const])],
  };
  if (index >= 0) {
    newPrompts[index] = savedPrompt;
  } else {
    newPrompts.push(savedPrompt);
  }
  // Saving one bookmark cannot certify a complete library, and a previous
  // account's memberships cannot become memberships of the current account.
  const meta = readSyncMeta(process.env, account);
  writeOfflineLibrarySnapshot({ ...snapshot, prompts: newPrompts });

  const newMeta: SyncMeta = meta
    ? { ...meta, promptCount: newPrompts.length }
    : {
        version: "2.0.0",
        lastSync: new Date().toISOString(),
        promptCount: newPrompts.length,
      };
  atomicWriteFileSync(getMetaPath(), JSON.stringify(newMeta, null, 2));
}

/**
 * Save a prompt to user's premium account
 */
export async function saveCommand(
  promptId: string,
  options: SaveOptions = {}
): Promise<void> {
  const account = await getLibraryAccount();
  const resolved = await resolvePromptById(promptId);
  const prompt = resolved.prompt;

  if (!prompt) {
    if (shouldOutputJson(options)) {
      writeJsonError(resolved.error ?? "not_found", resolved.message ?? `Prompt not found: ${promptId}`);
    } else {
      console.error(chalk.red(resolved.message ?? `Prompt not found: ${promptId}`));
    }
    process.exit(1);
  }

  // Step 2: Check if user is authenticated
  const loggedIn = await isLoggedIn();
  if (!loggedIn) {
    if (shouldOutputJson(options)) {
      writeJsonError("not_authenticated", "Please log in to save prompts", {
        hint: "Run 'jfp login' to sign in",
      });
    } else {
      console.error(chalk.yellow("Please log in to save prompts"));
      console.log(chalk.dim("Run 'jfp login' to sign in"));
    }
    process.exit(1);
  }

  // Step 3: Check if user has premium tier
  const user = await getCurrentUser();
  if (user && user.tier !== "premium") {
    if (shouldOutputJson(options)) {
      writeJsonError("requires_premium", "Saving prompts requires a premium subscription", {
        tier: user.tier,
      });
    } else {
      console.error(chalk.yellow("Saving prompts requires a premium subscription"));
      console.log(chalk.dim("Visit https://pro.jeffreysprompts.com/pricing to upgrade"));
    }
    process.exit(1);
  }

  if (!account || account !== await getLibraryAccount()) {
    const message = "The signed-in account changed while resolving the prompt. Retry the save.";
    if (shouldOutputJson(options)) writeJsonError("account_changed", message);
    else console.error(chalk.yellow(message));
    process.exit(1);
  }

  // Serialize the remote mutation as well as the cache write with full syncs.
  // Locking only the write would let a sync publish an older remote snapshot
  // after this command had successfully saved and cached the prompt.
  if (!acquireSyncLock()) {
    const message = "Another library save or sync is in progress. Please wait and try again.";
    if (shouldOutputJson(options)) {
      writeJsonError("sync_in_progress", message);
    } else {
      console.error(chalk.yellow(message));
    }
    process.exit(1);
  }

  let response: ApiResponse<SaveResponse | SaveErrorResponse>;
  let offlineCached = false;
  let cacheWarning: string | undefined;
  try {
    response = await new ApiClient().post<SaveResponse | SaveErrorResponse>(
      "/cli/saved",
      { promptId }
    );
    const errorData = response.data as SaveErrorResponse | undefined;
    const alreadySaved = !response.ok
      && response.status === 409 && errorData?.code === "already_saved";
    const data = response.ok ? response.data as SaveResponse | undefined : undefined;

    if (response.ok && (!data || typeof data.id !== "string" || !data.id
      || data.promptId !== promptId || typeof data.savedAt !== "string"
      || !Number.isFinite(Date.parse(data.savedAt)))) {
      response = { ok: false, status: response.status, error: "Invalid save response from server" };
    } else if (response.ok || alreadySaved) {
      try {
        // An already-saved prompt may still be missing on this machine, so
        // idempotent saves repair the offline cache too.
        if (!account || account !== await getLibraryAccount()) {
          throw new Error("The signed-in account changed during save");
        }
        updateOfflineLibrary({
          ...prompt,
          saved_at: data?.savedAt || new Date().toISOString(),
        }, account);
        offlineCached = true;
      } catch (err) {
        cacheWarning = `Saved to your account, but the offline cache could not be updated: ${err instanceof Error ? err.message : "Unknown error"}. Run 'jfp sync' to retry.`;
      }
    }
  } finally {
    // Release before reporting errors: process.exit does not run finally blocks.
    releaseSyncLock();
  }

  const cacheStatus = {
    offline_cached: offlineCached,
    ...(cacheWarning ? { warning: cacheWarning } : {}),
  };

  // Handle errors
  if (!response.ok) {
    // Auth error (token expired)
    if (isAuthError(response)) {
      if (shouldOutputJson(options)) {
        writeJsonError("session_expired", "Your session has expired. Please log in again.", {
          hint: "Run 'jfp login' to sign in",
        });
      } else {
        console.error(chalk.yellow("Your session has expired. Please log in again."));
        console.log(chalk.dim("Run 'jfp login' to sign in"));
      }
      process.exit(1);
    }

    // Permission error (not premium on server side)
    if (isPermissionError(response)) {
      if (shouldOutputJson(options)) {
        writeJsonError("requires_premium", "Saving prompts requires a premium subscription");
      } else {
        console.error(chalk.yellow("Saving prompts requires a premium subscription"));
        console.log(chalk.dim("Visit https://pro.jeffreysprompts.com/pricing to upgrade"));
      }
      process.exit(1);
    }

    // Not found on server (shouldn't happen if local check passed)
    if (isNotFoundError(response)) {
      if (shouldOutputJson(options)) {
        writeJsonError("not_found", `Prompt not found: ${promptId}`);
      } else {
        console.error(chalk.red(`Prompt not found: ${promptId}`));
      }
      process.exit(1);
    }

    // Older servers may report an explicit already_saved conflict.
    const errorData = response.data as SaveErrorResponse | undefined;
    if (response.status === 409 && errorData?.code === "already_saved") {
      if (shouldOutputJson(options)) {
        writeJson({
          saved: true,
          already_saved: true,
          prompt_id: promptId,
          title: prompt.title,
          message: `Already saved: ${prompt.title}`,
          ...cacheStatus,
        });
      } else {
        console.log(chalk.yellow(`Already saved: ${prompt.title}`));
        if (cacheWarning) console.error(chalk.yellow(cacheWarning));
      }
      return; // Not an error, just already saved
    }

    // Other errors
    if (shouldOutputJson(options)) {
      writeJsonError("save_failed", response.error || "Failed to save prompt");
    } else {
      console.error(chalk.red("Failed to save prompt:"), response.error);
    }
    process.exit(1);
  }

  // Success
  const data = response.data as SaveResponse;
  
  if (shouldOutputJson(options)) {
    writeJson({
      saved: true,
      prompt_id: data.promptId,
      title: prompt.title,
      saved_at: data.savedAt,
      ...(response.status === 200 ? { already_saved: true } : {}),
      ...cacheStatus,
    });
  } else {
    console.log(chalk.green(`${response.status === 200 ? "Already saved" : "Saved"}: ${prompt.title}`));
    if (cacheWarning) console.error(chalk.yellow(cacheWarning));
  }
}

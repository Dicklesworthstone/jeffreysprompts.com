/**
 * Save Command
 *
 * Saves a prompt to the user's premium account.
 * Requires authentication and premium subscription.
 */

import chalk from "chalk";
import {
  apiClient,
  type ApiResponse,
  isAuthError,
  isPermissionError,
  isNotFoundError,
} from "../lib/api-client";
import { isLoggedIn, getCurrentUser } from "../lib/credentials";
import { shouldOutputJson, atomicWriteFileSync } from "../lib/utils";
import { loadRegistry } from "../lib/registry-loader";
import {
  readOfflineLibrary,
  getLibraryPath,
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
  saved: boolean;
  prompt_id: string;
  title: string;
  saved_at: string;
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

function updateOfflineLibrary(prompt: SyncedPrompt): void {
  const existingPrompts = readOfflineLibrary();
  const index = existingPrompts.findIndex((p) => p.id === prompt.id);
  const newPrompts = [...existingPrompts];
  if (index >= 0) {
    newPrompts[index] = prompt;
  } else {
    newPrompts.push(prompt);
  }

  atomicWriteFileSync(getLibraryPath(), JSON.stringify(newPrompts, null, 2));

  const meta = readSyncMeta();
  const newMeta: SyncMeta = meta
    ? { ...meta, promptCount: newPrompts.length }
    : {
        version: "1.0.0",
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
  // Step 1: Check if prompt exists in local registry (dynamic)
  const registry = await loadRegistry();
  const prompt = registry.prompts.find((p) => p.id === promptId);

  if (!prompt) {
    if (shouldOutputJson(options)) {
      writeJsonError("not_found", `Prompt not found: ${promptId}`);
    } else {
      console.error(chalk.red(`Prompt not found: ${promptId}`));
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
    response = await apiClient.post<SaveResponse | SaveErrorResponse>(
      "/cli/saved-prompts",
      { prompt_id: promptId }
    );
    const errorData = response.data as SaveErrorResponse | undefined;
    const alreadySaved = !response.ok
      && (errorData?.code === "already_saved" || response.status === 409);
    const data = response.ok ? response.data as SaveResponse | undefined : undefined;

    if (response.ok && (!data || data.saved !== true
      || (data.prompt_id !== undefined && data.prompt_id !== promptId)
      || (data.title !== undefined && typeof data.title !== "string")
      || (data.saved_at !== undefined && typeof data.saved_at !== "string"))) {
      response = { ok: false, status: response.status, error: "Invalid save response from server" };
    } else if (response.ok || alreadySaved) {
      try {
        // An already-saved prompt may still be missing on this machine, so
        // idempotent saves repair the offline cache too.
        updateOfflineLibrary({
          ...prompt,
          title: data?.title || prompt.title,
          saved_at: data?.saved_at || new Date().toISOString(),
        });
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

    // Check for already saved (409 Conflict or specific error)
    const errorData = response.data as SaveErrorResponse | undefined;
    if (errorData?.code === "already_saved" || response.status === 409) {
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
      prompt_id: data.prompt_id || promptId,
      title: data.title || prompt.title,
      saved_at: data.saved_at || new Date().toISOString(),
      ...cacheStatus,
    });
  } else {
    console.log(chalk.green(`Saved: ${data.title || prompt.title}`));
    if (cacheWarning) console.error(chalk.yellow(cacheWarning));
  }
}

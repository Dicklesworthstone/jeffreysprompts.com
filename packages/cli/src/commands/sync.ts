/**
 * Sync Command
 *
 * Syncs the user's premium library to local cache for offline access.
 * Requires authentication and premium subscription.
 */

import { atomicWriteFileSync, shouldOutputJson, writeJsonStdout } from "../lib/utils";
import chalk from "chalk";
import boxen from "boxen";
import ora from "ora";
import { apiClient, isAuthError, isPermissionError } from "../lib/api-client";
import { isLoggedIn, getCurrentUser } from "../lib/credentials";
import {
  type SyncedPrompt,
  type SyncMeta,
  getLibraryDir,
  getLibraryPath,
  getMetaPath,
  readOfflineLibrary,
  readSyncMeta,
  parseSyncedPromptArray,
  formatSyncAge,
  acquireSyncLock,
  releaseSyncLock,
} from "../lib/offline";

export interface SyncOptions {
  force?: boolean;
  status?: boolean;
  json?: boolean;
}

export type VaultCompatAction = "sync" | "status" | string | undefined;

interface PromptsPage {
  prompts: unknown[];
  pagination: {
    hasMore: boolean;
    total: number;
    page?: number;
    limit?: number;
  };
}

const PROMPTS_PAGE_LIMIT = 100;
const MAX_SYNC_PAGES = 1000;

class InvalidSyncPayloadError extends Error {}

function writeMeta(meta: SyncMeta): void {
  const content = JSON.stringify(meta, null, 2);
  atomicWriteFileSync(getMetaPath(), content);
}

function writeLibrary(prompts: SyncedPrompt[]): void {
  const content = JSON.stringify(prompts, null, 2);
  atomicWriteFileSync(getLibraryPath(), content);
}

function writeJson(payload: Record<string, unknown>): Promise<void> {
  return writeJsonStdout(payload, true);
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): Promise<void> {
  return writeJson({ error: true, code, message, ...extra });
}

function isProcessExitSignal(error: unknown): boolean {
  return error instanceof Error && /^process\.exit\(\d+\)$/.test(error.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePromptsPage(payload: unknown): PromptsPage | null {
  if (!isRecord(payload)) return null;

  if (Array.isArray(payload.prompts)) {
    // Replacing the offline library also removes missing prompts. Require an
    // explicit, well-formed completion marker before treating this as a full
    // snapshot; missing/malformed pagination must never look like the last page.
    const pagination = payload.pagination;
    if (!isRecord(pagination)
      || typeof pagination.hasMore !== "boolean"
      || typeof pagination.total !== "number"
      || !Number.isSafeInteger(pagination.total)
      || pagination.total < 0
      || (pagination.page !== undefined && (
        typeof pagination.page !== "number"
        || !Number.isSafeInteger(pagination.page) || pagination.page < 1
      ))
      || (pagination.limit !== undefined && (
        typeof pagination.limit !== "number"
        || !Number.isSafeInteger(pagination.limit) || pagination.limit < 1
      ))) return null;

    return {
      prompts: payload.prompts,
      pagination: {
        hasMore: pagination.hasMore,
        total: pagination.total,
        page: pagination.page as number | undefined,
        limit: pagination.limit as number | undefined,
      },
    };
  }

  if (payload.ok === true && isRecord(payload.data)) {
    return normalizePromptsPage(payload.data);
  }

  return null;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeServerPrompt(prompt: unknown): unknown {
  if (!isRecord(prompt)) return null;

  const savedAt =
    normalizeOptionalString(prompt.saved_at) ??
    normalizeOptionalString(prompt.updated_at) ??
    normalizeOptionalString(prompt.updatedAt) ??
    normalizeOptionalString(prompt.created_at) ??
    normalizeOptionalString(prompt.createdAt);

  // Use the offline reader's validator below so a successful sync can never
  // store entries that disappear the next time the library is loaded.
  return {
    ...prompt,
    saved_at: savedAt,
  };
}

function summarizePromptChanges(
  existing: SyncedPrompt[],
  incoming: SyncedPrompt[]
): { changedPrompts: number; newPrompts: number; removedPrompts: number } {
  const existingById = new Map(existing.map((prompt) => [prompt.id, prompt]));
  const incomingIds = new Set(incoming.map((prompt) => prompt.id));
  let changedCount = 0;
  let newCount = 0;
  let removedCount = 0;

  for (const prompt of incoming) {
    const previous = existingById.get(prompt.id);
    if (!previous) {
      newCount += 1;
      changedCount += 1;
    } else if (JSON.stringify(previous) !== JSON.stringify(prompt)) {
      changedCount += 1;
    }
  }

  for (const prompt of existing) {
    if (!incomingIds.has(prompt.id)) {
      removedCount += 1;
      changedCount += 1;
    }
  }

  return { changedPrompts: changedCount, newPrompts: newCount, removedPrompts: removedCount };
}

/**
 * Show sync status
 */
async function showStatus(options: SyncOptions): Promise<void> {
  const meta = readSyncMeta();
  const prompts = readOfflineLibrary();
  const user = await getCurrentUser();
  const loggedIn = await isLoggedIn();

  if (shouldOutputJson(options)) {
    await writeJson({
      synced: meta !== null,
      lastSync: meta?.lastSync ?? null,
      promptCount: prompts.length,
      libraryPath: getLibraryPath(),
      authenticated: loggedIn,
      user: user ? { email: user.email, tier: user.tier } : null,
    });
    return;
  }

  let content = chalk.bold.cyan("Library Sync Status") + "\n\n";

  // Auth status
  content += chalk.green("Authentication:") + "\n";
  if (!loggedIn) {
    content += `  Status: ${chalk.yellow("Not logged in")}\n`;
    content += `  ${chalk.dim("Run 'jfp login' to sign in")}\n`;
  } else {
    content += `  Status: ${chalk.green("Authenticated")}\n`;
    if (user?.email) {
      content += `  Email: ${user.email}\n`;
    }
    if (user?.tier) {
      content += `  Tier: ${user.tier}\n`;
    }
  }

  // Sync status
  content += "\n" + chalk.green("Library:") + "\n";
  if (meta) {
    content += `  Last sync: ${formatSyncAge(meta.lastSync)} (${meta.lastSync})\n`;
    content += `  Prompts: ${prompts.length}\n`;
    content += `  Path: ${chalk.dim(getLibraryDir())}\n`;
  } else {
    content += `  Status: ${chalk.yellow("Never synced")}\n`;
    content += `  Path: ${chalk.dim(getLibraryDir())}\n`;
  }

  console.log(boxen(content, {
    padding: 1,
    borderStyle: "round",
    borderColor: "cyan",
  }));

  if (!meta) {
    console.log(chalk.dim("\nRun 'jfp sync' to download your library."));
  }
}

/**
 * Sync the user's premium library to local cache
 */
export async function syncCommand(options: SyncOptions = {}): Promise<void> {
  // Handle --status flag
  if (options.status) {
    return showStatus(options);
  }

  // Step 1: Check if user is authenticated
  const loggedIn = await isLoggedIn();
  if (!loggedIn) {
    if (shouldOutputJson(options)) {
      await writeJsonError("not_authenticated", "Please log in to sync your library", {
        hint: "Run 'jfp login' to sign in",
      });
    } else {
      console.error(chalk.yellow("Please log in to sync your library"));
      console.log(chalk.dim("Run 'jfp login' to sign in"));
    }
    process.exit(1);
  }

  // Step 2: Check if user has premium tier
  const user = await getCurrentUser();
  if (user && user.tier !== "premium") {
    if (shouldOutputJson(options)) {
      await writeJsonError("requires_premium", "Library sync requires a premium subscription", {
        tier: user.tier,
      });
    } else {
      console.error(chalk.yellow("Library sync requires a premium subscription"));
      console.log(chalk.dim("Visit https://pro.jeffreysprompts.com/pricing to upgrade"));
    }
    process.exit(1);
  }

  // Step 3: Serialize syncs with saves before reading the remote snapshot.
  if (!acquireSyncLock()) {
    if (shouldOutputJson(options)) {
      await writeJsonError("sync_in_progress", "Another library save or sync is in progress. Please wait and try again.");
    } else {
      console.error(chalk.yellow("Another library save or sync is in progress. Please wait and try again."));
    }
    process.exit(1);
  }

  // Step 4: Fetch the canonical prompt listing and refresh the local snapshot.
  const spinner = shouldOutputJson(options) ? null : ora("Syncing library...").start();

  try {
    const incomingPrompts: SyncedPrompt[] = [];
    const incomingIds = new Set<string>();
    let page = 1;
    let expectedTotal: number | undefined;
    let pageLimit: number | undefined;

    while (true) {
      const endpoint = `/cli/prompts?page=${page}&limit=${PROMPTS_PAGE_LIMIT}`;
      const response = await apiClient.get<unknown>(endpoint);

      if (!response.ok) {
        spinner?.fail("Sync failed");

        // Handle auth errors
        if (isAuthError(response)) {
          releaseSyncLock();
          if (shouldOutputJson(options)) {
            await writeJsonError("session_expired", "Your session has expired. Please log in again.", {
              hint: "Run 'jfp login' to sign in",
            });
          } else {
            console.error(chalk.yellow("Your session has expired. Please log in again."));
            console.log(chalk.dim("Run 'jfp login' to sign in"));
          }
          process.exit(1);
        }

        // Handle permission errors
        if (isPermissionError(response)) {
          releaseSyncLock();
          if (shouldOutputJson(options)) {
            await writeJsonError("requires_premium", "Library sync requires a premium subscription");
          } else {
            console.error(chalk.yellow("Library sync requires a premium subscription"));
            console.log(chalk.dim("Visit https://pro.jeffreysprompts.com/pricing to upgrade"));
          }
          process.exit(1);
        }

        // Other errors
        releaseSyncLock();
        if (shouldOutputJson(options)) {
          await writeJsonError("sync_failed", response.error || "Failed to sync library");
        } else {
          console.error(chalk.red("Failed to sync:"), response.error);
        }
        process.exit(1);
      }

      const parsedPage = normalizePromptsPage(response.data);
      if (!parsedPage) {
        throw new InvalidSyncPayloadError("Sync response must contain a prompts array and valid pagination metadata.");
      }

      const pagination = parsedPage.pagination;
      if (pagination.page !== undefined && pagination.page !== page) {
        throw new InvalidSyncPayloadError("Sync response returned an unexpected page number.");
      }
      if (expectedTotal !== undefined && pagination.total !== expectedTotal) {
        throw new InvalidSyncPayloadError("Library size changed during sync. Please retry to download a complete snapshot.");
      }
      expectedTotal = pagination.total;
      if (pagination.limit !== undefined) {
        if (pagination.limit > PROMPTS_PAGE_LIMIT
          || (pageLimit !== undefined && pagination.limit !== pageLimit)) {
          throw new InvalidSyncPayloadError("Sync response returned an inconsistent page size.");
        }
        pageLimit = pagination.limit;
      }
      if (parsedPage.prompts.length > (pageLimit ?? PROMPTS_PAGE_LIMIT)) {
        throw new InvalidSyncPayloadError("Sync response contains more prompts than the page limit.");
      }

      const { prompts: validPrompts, invalidCount } = parseSyncedPromptArray(
        parsedPage.prompts.map(normalizeServerPrompt)
      );
      if (invalidCount > 0) {
        throw new InvalidSyncPayloadError(`Sync response contains ${invalidCount} invalid prompt(s).`);
      }
      for (const prompt of validPrompts) {
        if (incomingIds.has(prompt.id)) {
          throw new InvalidSyncPayloadError("Sync response contains duplicate prompt IDs. Please retry to download a complete snapshot.");
        }
        incomingIds.add(prompt.id);
      }

      incomingPrompts.push(...validPrompts);
      if (incomingPrompts.length > expectedTotal) {
        throw new InvalidSyncPayloadError("Sync response contains more prompts than its declared total.");
      }

      if (!pagination.hasMore) {
        if (incomingPrompts.length !== expectedTotal) {
          throw new InvalidSyncPayloadError(`Incomplete sync response: received ${incomingPrompts.length} of ${expectedTotal} prompts.`);
        }
        break;
      }
      if (validPrompts.length === 0 || incomingPrompts.length === expectedTotal) {
        throw new InvalidSyncPayloadError("Sync pagination indicates more pages without any remaining prompts.");
      }

      page += 1;
      if (page > MAX_SYNC_PAGES) {
        throw new InvalidSyncPayloadError("Sync pagination exceeded the safety limit.");
      }
    }

    const existingPrompts = readOfflineLibrary();
    const { changedPrompts, newPrompts, removedPrompts } = summarizePromptChanges(
      existingPrompts,
      incomingPrompts
    );

    // Save to local cache
    const syncedAt = new Date().toISOString();
    writeLibrary(incomingPrompts);
    writeMeta({
      lastSync: syncedAt,
      promptCount: incomingPrompts.length,
      version: "1.0.0",
    });

    spinner?.succeed("Library synced");

    if (shouldOutputJson(options)) {
      await writeJson({
        synced: true,
        changedPrompts,
        newPrompts,
        removedPrompts,
        totalPrompts: incomingPrompts.length,
        expectedTotal: expectedTotal ?? incomingPrompts.length,
        force: options.force ?? false,
        syncedAt,
      });
    } else {
      if (options.force) {
        console.log(chalk.green(`\nDownloaded ${incomingPrompts.length} prompts to local library`));
      } else if (changedPrompts === 0) {
        console.log(chalk.dim("\nLibrary is already up to date"));
      } else if (removedPrompts > 0) {
        console.log(
          chalk.green(
            `\nSynced ${changedPrompts} changed prompts (${removedPrompts} removed, ${incomingPrompts.length} total)`
          )
        );
      } else {
        console.log(chalk.green(`\nSynced ${changedPrompts} changed prompts (${incomingPrompts.length} total)`));
      }
      console.log(chalk.dim(`Location: ${getLibraryDir()}`));
    }
  } catch (err) {
    if (isProcessExitSignal(err)) throw err;

    spinner?.fail("Sync failed");
    releaseSyncLock();
    if (shouldOutputJson(options)) {
      await writeJsonError(
        err instanceof InvalidSyncPayloadError ? "invalid_sync_payload" : "sync_failed",
        err instanceof Error ? err.message : "Unknown error"
      );
    } else {
      console.error(chalk.red("Sync failed:"), err instanceof Error ? err.message : err);
    }
    process.exit(1);
  }

  // Release the lock on success
  releaseSyncLock();
}

export async function vaultSyncCompatCommand(
  action: VaultCompatAction,
  options: SyncOptions = {}
): Promise<void> {
  if (action === "sync") {
    return syncCommand(options);
  }

  if (action === "status") {
    return syncCommand({ ...options, status: true });
  }

  const message =
    action === undefined
      ? "The vault command namespace is obsolete. Run 'jfp sync' to refresh your local prompt cache."
      : `The vault ${action} command is not available in this CLI build. Run 'jfp sync' to refresh your local prompt cache.`;

  if (shouldOutputJson(options)) {
    await writeJsonError("deprecated_command", message, { replacement: "jfp sync" });
  } else {
    console.error(chalk.yellow(message));
  }
  process.exit(1);
}

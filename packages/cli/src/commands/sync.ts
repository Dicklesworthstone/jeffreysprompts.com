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
import { loadRegistry } from "../lib/registry-loader";
import { loadPremiumLibrary, PremiumLibraryError } from "../lib/premium-library";
import { isLoggedIn, getCurrentUser } from "../lib/credentials";
import {
  type SyncedPrompt,
  type SyncMeta,
  getLibraryDir,
  getLibraryReadPath,
  getMetaPath,
  readOfflineLibrary,
  readSyncMeta,
  writeOfflineLibrarySnapshot,
  getLibraryAccount,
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

function writeMeta(meta: SyncMeta): void {
  const content = JSON.stringify(meta, null, 2);
  atomicWriteFileSync(getMetaPath(), content);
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
  const account = await getLibraryAccount();
  const meta = readSyncMeta(process.env, account);
  const prompts = readOfflineLibrary(process.env, account);
  const user = await getCurrentUser();
  const loggedIn = await isLoggedIn();

  if (shouldOutputJson(options)) {
    await writeJson({
      synced: meta !== null,
      lastSync: meta?.lastSync ?? null,
      promptCount: prompts.length,
      libraryPath: getLibraryReadPath(process.env, account),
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
    const account = await getLibraryAccount();
    if (!account) throw new PremiumLibraryError("Please log in to sync your library.", 401);
    const registry = await loadRegistry(process.env, { includeAccountCache: false });
    const incomingPrompts = await loadPremiumLibrary({ registry: registry.prompts });
    if (account !== await getLibraryAccount()) {
      throw new PremiumLibraryError("The signed-in account changed during sync. Run 'jfp sync' again.", 409, "invalid_response");
    }

    const existingPrompts = readOfflineLibrary(process.env, account);
    const { changedPrompts, newPrompts, removedPrompts } = summarizePromptChanges(
      existingPrompts,
      incomingPrompts
    );

    // Save to local cache
    const syncedAt = new Date().toISOString();
    writeOfflineLibrarySnapshot({
      schemaVersion: 2,
      prompts: incomingPrompts,
      completeScopes: ["mine", "saved", "pack"],
      lastSync: syncedAt,
      account,
    });
    writeMeta({
      lastSync: syncedAt,
      promptCount: incomingPrompts.length,
      version: "2.0.0",
    });

    spinner?.succeed("Library synced");

    if (shouldOutputJson(options)) {
      await writeJson({
        synced: true,
        changedPrompts,
        newPrompts,
        removedPrompts,
        totalPrompts: incomingPrompts.length,
        expectedTotal: incomingPrompts.length,
        minePrompts: incomingPrompts.filter((prompt) => prompt.sources?.includes("mine")).length,
        savedPrompts: incomingPrompts.filter((prompt) => prompt.sources?.includes("saved")).length,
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
        err instanceof PremiumLibraryError && err.status === 401 ? "session_expired"
          : err instanceof PremiumLibraryError && err.status === 403 ? "requires_premium"
          : err instanceof PremiumLibraryError && err.code === "invalid_response" ? "invalid_sync_payload" : "sync_failed",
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

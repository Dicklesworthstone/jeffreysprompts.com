import chalk from "chalk";
import { z } from "zod";
import { ApiClient, type ApiResponse } from "../lib/api-client";
import { isLoggedIn, getCurrentUser } from "../lib/credentials";
import { shouldOutputJson, atomicWriteFileSync } from "../lib/utils";
import { isCloudPromptId, resolvePromptById, type ResolvedPrompt } from "../lib/prompt-resolution";
import {
  BookmarkDetails, canonicalLibraryId, readOfflineLibrarySnapshot, writeOfflineLibrarySnapshot,
  getLibraryAccount, getMetaPath, readSyncMeta, acquireSyncLock, releaseSyncLock,
  toOfflineLibraryPrompt,
  type SyncedPrompt, type OfflineLibrarySnapshot,
} from "../lib/offline";

export interface SaveOptions {
  json?: boolean;
  labels?: string;
  clearLabels?: boolean;
  rating?: string | number;
}

const SaveReceipt = BookmarkDetails.extend({
  id: z.string().min(1), promptId: z.string(), savedAt: z.string().refine((s) => Number.isFinite(Date.parse(s))),
});
const DeleteReceipt = z.object({ deleted: z.literal(true), promptId: z.string() });
const MissingBookmark = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.literal("NOT_FOUND"), message: z.literal("Saved prompt not found") }),
});
const AlreadySaved = z.object({ code: z.literal("already_saved") });

function fail(options: SaveOptions, code: string, message: string, extra: Record<string, unknown> = {}): never {
  if (shouldOutputJson(options)) console.log(JSON.stringify({ error: true, code, message, ...extra }));
  else console.error(chalk.yellow(message));
  process.exit(1);
}

function parseBookmarkOptions(options: SaveOptions): BookmarkDetails {
  if (options.clearLabels && options.labels !== undefined) {
    fail(options, "invalid_bookmark", "Choose either --labels or --clear-labels.");
  }
  const tags = options.clearLabels ? [] : options.labels === undefined ? undefined
    : String(options.labels).split(",").map(s => s.trim()).filter(Boolean);
  const rating = options.rating;
  const personalRating = rating === undefined ? undefined : rating === "none" ? null
    : String(rating).trim() ? Number(rating) : NaN;
  const details = BookmarkDetails.safeParse({
    ...(tags === undefined ? {} : { tags }),
    ...(personalRating === undefined ? {} : { personalRating }),
  });
  if (!details.success) fail(options, "invalid_bookmark", "Use up to 10 comma-separated labels and a rating from 0 to 5 in half-star steps, or 'none'.");
  return details.data;
}

async function mutationClient(account: string | null, options: SaveOptions) {
  if (!await isLoggedIn()) {
    fail(options, "not_authenticated", "Please log in to manage saved prompts.", { hint: "Run 'jfp login' to sign in" });
  }
  const user = await getCurrentUser();
  if (user && user.tier !== "premium") {
    fail(options, "requires_premium", "Saving prompts requires a premium subscription.", { tier: user.tier });
  }
  if (!account || account !== await getLibraryAccount()) {
    fail(options, "account_changed", "The signed-in account changed. Retry for the current account.");
  }
  return { account, client: new ApiClient({ expectedAccount: account }) };
}

function requireLibraryLock(options: SaveOptions) {
  if (!acquireSyncLock()) {
    fail(options, "sync_in_progress", "Another bookmark change or sync is in progress. Please wait and try again.");
  }
}

function failResponse(options: SaveOptions, response: ApiResponse<unknown>, id: string, action: "save" | "unsave"): never {
  if (response.status === 401) fail(options, "session_expired", "Your session has expired. Please log in again.", { hint: "Run 'jfp login' to sign in" });
  if (response.status === 403) fail(options, "requires_premium", response.error ?? "Managing bookmarks requires a premium subscription.");
  if (response.status === 404) fail(options, "not_found", response.error ?? `Prompt not found: ${id}`);
  fail(options, `${action}_failed`, response.error ?? `Failed to ${action} prompt.`);
}

function updateOfflineLibrary(id: string, account: string, saved?: SyncedPrompt): void {
  const previous = readOfflineLibrarySnapshot(process.env, account);
  // An unsave must never adopt or edit a legacy cache with no known owner.
  if (!saved && previous?.account !== account) return;
  const snapshot: OfflineLibrarySnapshot = previous?.account === account ? previous : {
    schemaVersion: 2,
    prompts: (previous?.prompts ?? []).map(({ sources, bookmark, ...cached }) => cached),
    completeScopes: [], lastSync: null, account,
  };
  const prompts = [...snapshot.prompts];
  const index = prompts.findIndex(p => p.id === id);
  const existing = prompts[index];
  if (saved) {
    const prompt: SyncedPrompt = {
      ...saved, sources: [...new Set([...(existing?.sources ?? []), "saved" as const])],
      promptSource: saved.promptSource ?? existing?.promptSource,
      bookmark: { ...existing?.bookmark, ...saved.bookmark },
    };
    if (index === -1) prompts.push(prompt);
    else prompts[index] = prompt;
  } else {
    if (!existing?.sources?.includes("saved")) return;
    const sources = existing.sources.filter(source => source !== "saved");
    if (sources.length) {
      const { bookmark, ...remaining } = existing;
      prompts[index] = { ...remaining, sources };
    } else {
      prompts.splice(index, 1);
    }
  }
  const meta = readSyncMeta(process.env, account);
  writeOfflineLibrarySnapshot({ ...snapshot, prompts });
  atomicWriteFileSync(getMetaPath(), JSON.stringify({
    version: "2.0.0", lastSync: new Date().toISOString(), ...meta, promptCount: prompts.length,
  }, null, 2));
}

async function reconcile(id: string, account: string, saved?: SyncedPrompt): Promise<string | undefined> {
  try {
    if (account !== await getLibraryAccount()) throw new Error("the signed-in account changed");
    updateOfflineLibrary(id, account, saved);
  } catch (err) {
    return `Bookmark updated on the server, but the offline cache could not be updated: ${err instanceof Error ? err.message : "unknown error"}. Run 'jfp sync' to retry.`;
  }
}

export async function saveCommand(promptId: string, options: SaveOptions = {}): Promise<void> {
  const requested = parseBookmarkOptions(options);
  const id = canonicalLibraryId(promptId);
  const expectedAccount = await getLibraryAccount();
  // Public bookmarks refer to the published template even when a scratchpad
  // file has the same ID. Preserve legacy account IDs when no public ID exists.
  const cloud = isCloudPromptId(id);
  // Updating bookmark labels/rating needs an ID and the canonical save receipt,
  // not a new detail download. An owned snapshot supplies reconciliation content
  // without admitting a scratchpad shadow of the UUID.
  const snapshot = expectedAccount ? readOfflineLibrarySnapshot(process.env, expectedAccount) : null;
  const records = snapshot && snapshot.account === expectedAccount ? snapshot.prompts.filter(prompt => prompt.id === id) : [];
  const record = records.length === 1 ? records[0] : undefined;
  const cached: ResolvedPrompt | undefined = record ? { prompt: toOfflineLibraryPrompt(record), promptSource: record.promptSource } : undefined;
  const first = cloud && cached?.prompt ? cached : await resolvePromptById(id, { promptSource: cloud ? "user" : "registry" });
  const resolved = first.error === "not_found"
    ? !cloud && !expectedAccount ? first : !cloud && cached?.prompt ? cached
      : await resolvePromptById(id, cloud ? { promptSource: "premium" } : { remoteOnly: true }) : first;
  const prompt = resolved.prompt;
  if (!prompt) fail(options, resolved.error ?? "not_found", resolved.message ?? `Prompt not found: ${id}`);
  const { client, account } = await mutationClient(expectedAccount, options);

  let response: ApiResponse<unknown>;
  let receipt: z.infer<typeof SaveReceipt> | undefined;
  let alreadySaved = false;
  let warning: string | undefined;
  requireLibraryLock(options);
  try {
    response = await client.post("/cli/saved", { promptId: id, ...requested }, { redirect: "error" });
    if (response.ok) {
      const result = SaveReceipt.safeParse(response.data);
      if (!result.success || canonicalLibraryId(result.data.promptId) !== id
        || (requested.tags !== undefined && JSON.stringify(result.data.tags) !== JSON.stringify(requested.tags))
        || (requested.personalRating !== undefined && result.data.personalRating !== requested.personalRating)) {
        response = { ok: false, status: response.status, error: "Invalid save response from server" };
      } else {
        receipt = result.data;
        alreadySaved = response.status === 200;
      }
    } else if (response.status === 409 && AlreadySaved.safeParse(response.data).success && !Object.keys(requested).length) {
      // Older servers confirm existing bookmarks without returning a timestamp.
      alreadySaved = true;
    }
    if (receipt || alreadySaved) {
      warning = await reconcile(id, account, {
        ...prompt, id, saved_at: receipt?.savedAt ?? new Date().toISOString(),
        ...((resolved.promptSource === "registry" || resolved.promptSource === "user" || resolved.promptSource === "premium")
          ? { promptSource: resolved.promptSource } : {}),
        bookmark: BookmarkDetails.parse(receipt ?? {}),
      });
    }
  } finally {
    releaseSyncLock();
  }
  if (!receipt && !alreadySaved) failResponse(options, response, id, "save");
  if (shouldOutputJson(options)) {
    console.log(JSON.stringify({
      saved: true, prompt_id: id, title: prompt.title, saved_at: receipt?.savedAt,
      ...(receipt && { bookmark: BookmarkDetails.parse(receipt) }),
      ...(alreadySaved && { already_saved: true }), offline_cached: !warning, warning,
    }));
  } else {
    console.log(chalk.green(`${alreadySaved && Object.keys(requested).length ? "Updated bookmark" : alreadySaved ? "Already saved" : "Saved"}: ${prompt.title}`));
    if (warning) console.error(chalk.yellow(warning));
  }
}

/** Removal by ID also works when the original prompt is no longer readable. */
export async function unsaveCommand(promptId: string, options: SaveOptions = {}): Promise<void> {
  const id = canonicalLibraryId(promptId);
  const expectedAccount = await getLibraryAccount();
  const { client, account } = await mutationClient(expectedAccount, options);
  let response: ApiResponse<unknown>;
  let absent = false;
  let warning: string | undefined;
  requireLibraryLock(options);
  try {
    response = await client.delete("/cli/saved", { body: JSON.stringify({ promptId: id }), redirect: "error" });
    if (response.ok) {
      const receipt = DeleteReceipt.safeParse(response.data);
      if (!receipt.success || canonicalLibraryId(receipt.data.promptId) !== id) {
        response = { ok: false, status: response.status, error: "Invalid bookmark removal response from server" };
      }
    } else {
      absent = response.status === 404 && MissingBookmark.safeParse(response.data).success;
    }
    if (response.ok || absent) warning = await reconcile(id, account);
  } finally {
    releaseSyncLock();
  }
  if (!response.ok && !absent) failResponse(options, response, id, "unsave");
  if (shouldOutputJson(options)) {
    console.log(JSON.stringify({ saved: false, prompt_id: id, already_absent: absent, offline_reconciled: !warning, warning }));
  } else {
    console.log(chalk.green(`${absent ? "Already absent from saved prompts" : "Removed bookmark"}: ${id}`));
    if (warning) console.error(chalk.yellow(warning));
  }
}

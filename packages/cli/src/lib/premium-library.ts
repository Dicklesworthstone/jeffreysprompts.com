import type { Prompt } from "@jeffreysprompts/core/prompts";
import { ApiClient } from "./api-client";
import { BookmarkDetails, canonicalLibraryId, getLibraryAccount, readOfflineScopes, isLibrarySource, normalizeSyncedPrompt, type LibrarySource, type SyncedPrompt } from "./offline";

export type PremiumLibraryScope = "all" | "mine" | "saved";

export class PremiumLibraryError extends Error {
  constructor(message: string, readonly status: number, readonly code: "invalid_response" | "api_error" | "offline_scope_unavailable" = "api_error") {
    super(message);
  }
}

const PAGE_LIMIT = 100;
const MAX_PAGES = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new PremiumLibraryError(message, 200, "invalid_response");
}

/** Read every page before exposing a result. A partial response is never an empty library. */
async function readPages(client: ApiClient, endpoint: string, key: "prompts" | "saved"): Promise<unknown[]> {
  const entries: unknown[] = [];
  let expectedTotal: number | undefined;
  let expectedLimit: number | undefined;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await client.get<unknown>(`${endpoint}?page=${page}&limit=${PAGE_LIMIT}`);
    if (!response.ok) throw new PremiumLibraryError(response.error || "Failed to load your library", response.status);
    const data = response.data;
    if (!isRecord(data) || !Array.isArray(data[key]) || !isRecord(data.pagination)) {
      invalid("Library response must contain a valid list and pagination metadata.");
    }
    const pagination = data.pagination;
    const total = pagination.total;
    const limit = pagination.limit;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0
      || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_LIMIT
      || pagination.page !== page || typeof pagination.hasMore !== "boolean"
      || (expectedTotal !== undefined && expectedTotal !== total)
      || (expectedLimit !== undefined && expectedLimit !== limit)) {
      invalid("Library pagination is invalid or changed during the download. Run 'jfp sync' again.");
    }
    expectedTotal = total;
    expectedLimit = limit;
    const batch = data[key] as unknown[];
    if (batch.length > limit) invalid("Library response contains more entries than its page limit.");

    if (key === "saved") {
      // The saved endpoint counts bookmark rows before removing inaccessible
      // prompts. Empty visible pages are valid; raw offsets still prove that
      // every bookmark page was visited.
      const offset = (page - 1) * limit;
      if (batch.length > Math.max(0, Math.min(limit, total - offset))
        || pagination.hasMore !== (page * limit < total)
        || (page > 1 && offset >= total)) invalid("Saved-prompt pagination is inconsistent.");
    }
    entries.push(...batch);
    if (entries.length > total) invalid("Library response contains more entries than its declared total.");
    if (!pagination.hasMore) {
      if (key === "prompts" && entries.length !== total) {
        invalid(`Incomplete library response: received ${entries.length} of ${total} prompts.`);
      }
      return entries;
    }
    if (key === "prompts" && (batch.length === 0 || entries.length === total)) {
      invalid("Library pagination indicates more pages without any remaining prompts.");
    }
  }
  invalid("Library pagination exceeded the safety limit.");
}

function normalizeLibraryPrompt(value: unknown): SyncedPrompt {
  if (!isRecord(value)) invalid("Library contains an invalid prompt.");
  const prompt = normalizeSyncedPrompt(value);
  if (!prompt || !prompt.sources) {
    invalid("Library prompt content or source membership is invalid. Update the server and retry.");
  }
  if (value.source !== undefined && (!isLibrarySource(value.source) || !prompt.sources.includes(value.source))) {
    invalid("Library prompt source disagrees with its memberships.");
  }
  return prompt;
}

/**
 * The canonical premium API exposes /cli/prompts and /cli/saved. The latter
 * also includes public-registry bookmarks omitted by /cli/prompts.
 */
export async function loadPremiumLibrary(options: {
  scope?: PremiumLibraryScope;
  registry: Prompt[];
  env?: NodeJS.ProcessEnv;
  client?: ApiClient;
}): Promise<SyncedPrompt[]> {
  const scope = options.scope ?? "all";
  const client = options.client ?? new ApiClient({ env: options.env });
  const account = await getLibraryAccount(options.env);
  const checkAccount = async () => {
    if (account && account !== await getLibraryAccount(options.env)) {
      invalid("The signed-in account changed while loading the library. Retry for the current account.");
    }
  };
  const byId = new Map<string, SyncedPrompt>();

  if (scope !== "saved") {
    for (const entry of await readPages(client, "/cli/prompts", "prompts")) {
      const prompt = normalizeLibraryPrompt(entry);
      if (byId.has(prompt.id)) invalid("Library contains duplicate prompt IDs. Retry to download a complete snapshot.");
      byId.set(prompt.id, prompt);
    }
    if (scope === "mine") {
      await checkAccount();
      return [...byId.values()].filter((prompt) => prompt.sources!.includes("mine"));
    }
  }

  const saved = await readPages(client, "/cli/saved", "saved");
  const publicById = new Map(options.registry.map((prompt) => [prompt.id, prompt]));
  const savedIds = new Set<string>();
  // /saved is authoritative for bookmark membership. A bookmark removed while
  // the preceding library was being read must not remain labelled as saved.
  for (const prompt of byId.values()) {
    prompt.sources = prompt.sources!.filter((source) => source !== "saved");
  }

  for (const entry of saved) {
    if (!isRecord(entry) || typeof entry.promptId !== "string" || !entry.promptId
      || typeof entry.savedAt !== "string" || !Number.isFinite(Date.parse(entry.savedAt))
      || !(entry.prompt === null || isRecord(entry.prompt))) invalid("Saved library contains an invalid bookmark.");
    const id = canonicalLibraryId(entry.promptId);
    if (savedIds.has(id)) invalid("Saved library contains duplicate prompt IDs. Retry the download.");
    savedIds.add(id);
    const existing = byId.get(id);
    const detail = entry.prompt;
    if (detail && (typeof detail.id !== "string" || canonicalLibraryId(detail.id) !== id)) invalid("Saved prompt ID does not match its bookmark.");
    const content = detail ?? existing ?? publicById.get(id);
    if (!content) invalid(`Saved prompt ${id} is not in the public catalog. Run 'jfp refresh' and retry.`);
    const sources: LibrarySource[] = [...(existing?.sources ?? []), "saved"];
    const bookmark = BookmarkDetails.safeParse(entry);
    if (!bookmark.success) invalid(`Saved prompt ${id} has invalid bookmark metadata.`);
    const prompt = normalizeSyncedPrompt({
      ...content, id, saved_at: entry.savedAt, sources, bookmark: bookmark.data,
    });
    if (!prompt) invalid(`Saved prompt ${id} has invalid or missing content.`);
    byId.set(id, prompt);
  }
  await checkAccount();
  return [...byId.values()].filter((prompt) => prompt.sources!.length > 0);
}

/** Discovery can use a complete account snapshot explicitly or during a network outage. */
export async function loadDiscoveryLibrary(scopes: LibrarySource[], registry: Prompt[], offline: boolean) {
  if (!offline) {
    try {
      const scope = scopes.length > 1 ? "all" : scopes[0] === "saved" ? "saved" : "mine";
      const prompts = await loadPremiumLibrary({ scope, registry });
      return { prompts: prompts.filter((prompt) => scopes.some((source) => prompt.sources?.includes(source))), offline: false };
    } catch (error) {
      if (!(error instanceof PremiumLibraryError) || (error.status !== 0 && error.status < 500)) throw error;
    }
  }
  const prompts = await readOfflineScopes(scopes);
  if (prompts === null) {
    throw new PremiumLibraryError(
      "No complete offline snapshot exists for this scope and account. Run 'jfp sync' online, or use 'jfp search --local' to search cached content.",
      0, "offline_scope_unavailable",
    );
  }
  return { prompts, offline: true };
}

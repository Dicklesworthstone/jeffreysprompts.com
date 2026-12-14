/**
 * Offline Mode Utilities
 *
 * Provides network detection and cached data fallback for CLI commands.
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { createHash } from "crypto";
import { z } from "zod";
import {
  PromptChangeSchema,
  PromptDifficultySchema,
  PromptVariableSchema,
  type Prompt,
  type PromptCategory,
} from "@jeffreysprompts/core/prompts";
import { getConfigDir } from "./config";
import { loadCredentials } from "./credentials";
import { atomicWriteFileSync, resolveSafeChildPath } from "./utils";

export type LibrarySource = "mine" | "saved" | "pack";
export type LibraryPromptSource = "registry" | "user" | "premium";

/** Bookmark labels are separate from the prompt author's discovery tags. */
export const BookmarkDetails = z.object({
  tags: z.array(z.string()).max(10).optional(),
  personalRating: z.number().min(0).max(5).multipleOf(0.5).nullable().optional(),
});
export type BookmarkDetails = z.infer<typeof BookmarkDetails>;

const CLOUD_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function canonicalLibraryId(id: string): string {
  return CLOUD_UUID.test(id) ? id.toLowerCase() : id;
}

export interface SyncedPrompt {
  id: string;
  title: string;
  content: string;
  description?: string;
  category?: string;
  tags?: string[];
  saved_at: string;
  author?: string;
  twitter?: string;
  version?: string;
  created?: string;
  updatedAt?: string;
  featured?: boolean;
  difficulty?: Prompt["difficulty"];
  estimatedTokens?: number;
  variables?: Prompt["variables"];
  whenToUse?: string[];
  tips?: string[];
  examples?: string[];
  changelog?: Prompt["changelog"];
  /** Account-library membership supplied by the premium API, not inferred from timestamps. */
  sources?: LibrarySource[];
  /** Document origin, distinct from account memberships such as saved or pack. */
  promptSource?: LibraryPromptSource;
  bookmark?: BookmarkDetails;
}

export interface OfflineLibrarySnapshot {
  schemaVersion: 2;
  prompts: SyncedPrompt[];
  /** Only a complete download can certify that a scope contains every matching prompt. */
  completeScopes: LibrarySource[];
  lastSync: string | null;
  /** One-way identity binding; never persist access tokens in the library. */
  account?: string;
}

export interface SyncMeta {
  lastSync: string;
  promptCount: number;
  version: string;
}

const SAFE_SYNCED_PROMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Stable across credential refreshes; environment tokens use an irreversible fingerprint. */
export async function getLibraryAccount(env = process.env): Promise<string | null> {
  const credentials = env.JFP_TOKEN ? null : await loadCredentials(env);
  const identity = env.JFP_TOKEN ? `token:${env.JFP_TOKEN}` : credentials ? `user:${credentials.user_id}` : null;
  return identity ? libraryAccountFingerprint(identity, env) : null;
}

/** Bind a credential already selected for an HTTP request to its cache owner. */
export function libraryAccountFingerprint(identity: string, env: NodeJS.ProcessEnv): string {
  const endpoint = env.JFP_PREMIUM_API_URL
    ?? (env.JFP_PREMIUM_URL ? `${env.JFP_PREMIUM_URL.replace(/\/$/, "")}/api` : "https://pro.jeffreysprompts.com/api");
  return createHash("sha256").update(`${endpoint.replace(/\/+$/, "")}\0${identity}`).digest("hex");
}

export function isLibrarySource(value: unknown): value is LibrarySource {
  return value === "mine" || value === "saved" || value === "pack";
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags = value.filter((tag): tag is string => typeof tag === "string");
  return tags.length ? tags : [];
}

/** Normalize API responses and cached records with the same validation rules. */
export function normalizeSyncedPrompt(value: unknown): SyncedPrompt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.metadata != null && (typeof record.metadata !== "object" || Array.isArray(record.metadata))) return null;
  // The premium detail, library and bookmark endpoints all carry template fields
  // inside metadata. Historical snapshots and public prompts use top-level fields.
  const metadata = (record.metadata ?? {}) as Record<string, unknown>;
  const candidate = { ...record };
  for (const key of ["variables", "whenToUse", "when_to_use", "tips", "examples", "changelog",
    "difficulty", "estimatedTokens", "estimated_tokens", "featured", "twitter", "author"]) {
    if (candidate[key] == null) candidate[key] = metadata[key];
  }

  if (typeof candidate.id !== "string" || !SAFE_SYNCED_PROMPT_ID.test(candidate.id)) {
    return null;
  }
  if (typeof candidate.title !== "string" || candidate.title.trim().length === 0) {
    return null;
  }
  if (typeof candidate.content !== "string" || candidate.content.trim().length === 0) {
    return null;
  }
  const savedAt =
    normalizeOptionalString(candidate.saved_at) ??
    normalizeOptionalString(candidate.updated_at) ??
    normalizeOptionalString(candidate.updatedAt) ??
    normalizeOptionalString(candidate.created_at) ??
    normalizeOptionalString(candidate.createdAt) ??
    normalizeOptionalString(candidate.created);
  if (!savedAt?.trim()) return null;

  // Invalid definitions must reject the record, never silently turn a required
  // or constrained template into an unvalidated plain-text prompt.
  const variables = PromptVariableSchema.array().optional().safeParse(candidate.variables ?? undefined);
  const changelog = PromptChangeSchema.array().optional().safeParse(candidate.changelog ?? undefined);
  if (!variables.success || !changelog.success) return null;
  if (variables.data && new Set(variables.data.map((variable) => variable.name)).size !== variables.data.length) {
    return null;
  }
  const difficulty = PromptDifficultySchema.safeParse(candidate.difficulty);
  const estimatedTokens = candidate.estimatedTokens ?? candidate.estimated_tokens;
  const sources = candidate.sources;
  if (sources !== undefined && (!Array.isArray(sources)
    || sources.length === 0 || !sources.every(isLibrarySource)
    || new Set(sources).size !== sources.length)) return null;
  const promptSource = candidate.promptSource
    ?? (candidate.source === "user" || candidate.source === "premium" ? candidate.source : undefined);
  if (promptSource !== undefined && promptSource !== "registry"
    && promptSource !== "user" && promptSource !== "premium") return null;

  const bookmark = BookmarkDetails.optional().safeParse(candidate.bookmark);
  if (!bookmark.success) return null;
  return {
    id: canonicalLibraryId(candidate.id),
    title: candidate.title,
    content: candidate.content,
    saved_at: savedAt,
    description: normalizeOptionalString(candidate.description),
    category: normalizeOptionalString(candidate.category),
    tags: normalizeStrings(candidate.tags),
    author: normalizeOptionalString(candidate.author),
    twitter: normalizeOptionalString(candidate.twitter),
    version: typeof candidate.version === "number" && Number.isSafeInteger(candidate.version) && candidate.version >= 0
      ? String(candidate.version)
      : normalizeOptionalString(candidate.version),
    created:
      normalizeOptionalString(candidate.created) ??
      normalizeOptionalString(candidate.created_at) ??
      normalizeOptionalString(candidate.createdAt),
    updatedAt: normalizeOptionalString(candidate.updatedAt) ?? normalizeOptionalString(candidate.updated_at),
    featured: typeof candidate.featured === "boolean" ? candidate.featured : undefined,
    difficulty: difficulty.success ? difficulty.data : undefined,
    estimatedTokens: typeof estimatedTokens === "number" && Number.isFinite(estimatedTokens) && estimatedTokens > 0
      ? estimatedTokens
      : undefined,
    variables: variables.data,
    whenToUse: normalizeStrings(candidate.whenToUse ?? candidate.when_to_use),
    tips: normalizeStrings(candidate.tips),
    examples: normalizeStrings(candidate.examples),
    changelog: changelog.data,
    sources: sources as LibrarySource[] | undefined,
    ...(promptSource ? { promptSource } : {}),
    ...(bookmark.data ? { bookmark: bookmark.data } : {}),
  };
}

/** Only advertise a source when the library established it, never from saved/pack membership alone. */
export function libraryPromptSource(prompt: SyncedPrompt, offline: boolean): LibraryPromptSource | "cache" | undefined {
  if (offline) return "cache";
  return prompt.promptSource ?? (prompt.sources?.includes("mine") ? "user" : undefined);
}

export function parseSyncedPromptArray(input: unknown): {
  prompts: SyncedPrompt[];
  invalidCount: number;
  isArray: boolean;
} {
  if (!Array.isArray(input)) {
    return { prompts: [], invalidCount: 0, isArray: false };
  }

  const prompts: SyncedPrompt[] = [];
  let invalidCount = 0;
  for (const item of input) {
    const normalized = normalizeSyncedPrompt(item);
    if (normalized) {
      prompts.push(normalized);
    } else {
      invalidCount += 1;
    }
  }

  return { prompts, invalidCount, isArray: true };
}

const promptCategoryValues: PromptCategory[] = [
  "ideation",
  "documentation",
  "automation",
  "refactoring",
  "testing",
  "debugging",
  "workflow",
  "communication",
];

const promptCategorySet = new Set(promptCategoryValues);
const OFFLINE_PROMPT_AUTHOR = "JeffreysPrompts Library";

export function normalizePromptCategory(category?: string): PromptCategory {
  if (!category) return "workflow";
  const normalized = category.toLowerCase();
  return promptCategorySet.has(normalized as PromptCategory)
    ? (normalized as PromptCategory)
    : "workflow";
}

export function normalizePromptDate(value: string | null | undefined): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return new Date().toISOString().split("T")[0]!;
  }
  return value.split("T")[0]!;
}

export function toOfflineLibraryPrompt(offline: SyncedPrompt): Prompt {
  return {
    id: offline.id,
    title: offline.title,
    description: offline.description ?? "",
    content: offline.content,
    category: normalizePromptCategory(offline.category),
    tags: offline.tags ?? [],
    author: offline.author ?? OFFLINE_PROMPT_AUTHOR,
    twitter: offline.twitter,
    version: offline.version ?? "1.0.0",
    created: normalizePromptDate(offline.created ?? offline.saved_at),
    updatedAt: offline.updatedAt ? normalizePromptDate(offline.updatedAt) : undefined,
    featured: offline.featured ?? false,
    difficulty: offline.difficulty,
    estimatedTokens: offline.estimatedTokens,
    variables: offline.variables,
    whenToUse: offline.whenToUse,
    tips: offline.tips,
    examples: offline.examples,
    changelog: offline.changelog,
  };
}

/**
 * Get the path to the synced library directory
 */
export function getLibraryDir(env = process.env): string {
  return join(getConfigDir(env), "library");
}

/**
 * Get the path to the synced prompts file
 */
export function getLibraryPath(env = process.env): string {
  return join(getLibraryDir(env), "prompts.json");
}

/**
 * Get the path to the sync metadata file
 */
export function getMetaPath(env = process.env): string {
  return join(getLibraryDir(env), "sync.meta.json");
}

/**
 * Get the path to the sync lock file
 */
export function getLockPath(env = process.env): string {
  return join(getLibraryDir(env), ".sync.lock");
}

/**
 * Lock file timeout in milliseconds (stale locks older than this are ignored)
 */
const LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Acquire a lock for sync operations.
 * Returns true if lock acquired, false if another sync is in progress.
 *
 * Uses a simple file-based lock with timestamp to handle stale locks
 * from crashed processes.
 */
export function acquireSyncLock(isRetry = false, env = process.env): boolean {
  const lockPath = getLockPath(env);
  const lockDir = dirname(lockPath);

  // Ensure directory exists
  mkdirSync(lockDir, { recursive: true });

  // No existing lock - try to create exclusively
  try {
    writeFileSync(lockPath, String(Date.now()), { flag: "wx" });
    return true; // We successfully created the lock atomically
  } catch (err) {
    // If file already exists, check if it's stale
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const lockContent = readFileSync(lockPath, "utf-8");
        const lockTime = Number.parseInt(lockContent, 10);
        
        if (Number.isFinite(lockTime) && Date.now() - lockTime >= LOCK_TIMEOUT_MS) {
          // Stale lock: prevent race condition by unlinking instead of overwriting,
          // then retrying the atomic 'wx' creation.
          if (!isRetry) {
             try {
               unlinkSync(lockPath);
             } catch {
               // Another process may have already unlinked it — that's fine
             }
             return acquireSyncLock(true, env);
          }
        }
      } catch {
        // Can't read/write, give up
      }
      return false; // Lock is held and not stale, or we failed to read it
    }
    
    // Any non-EEXIST error means we failed to acquire a lock (permissions, etc.)
    return false;
  }
}

/**
 * Release the sync lock.
 */
export function releaseSyncLock(env = process.env): void {
  const lockPath = getLockPath(env);
  try {
    if (existsSync(lockPath)) {
      unlinkSync(lockPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Check if the synced library exists
 */
export function hasOfflineLibrary(env = process.env, account?: string | null): boolean {
  return readOfflineLibrarySnapshot(env, account) !== null;
}

/**
 * Read the sync metadata
 */
export function readSyncMeta(env = process.env, account?: string | null): SyncMeta | null {
  const { snapshot, path } = locateLibrary(env, account);
  if (!snapshot) return null;
  if (snapshot?.lastSync) {
    return { lastSync: snapshot.lastSync, promptCount: snapshot.prompts.length, version: "2.0.0" };
  }
  const metaPath = join(dirname(path), "sync.meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(readFileSync(metaPath, "utf-8")) as SyncMeta;
  } catch {
    return null;
  }
}

/**
 * Read prompts from the synced library cache
 */
export function readOfflineLibrary(env = process.env, account?: string | null): SyncedPrompt[] {
  return readOfflineLibrarySnapshot(env, account)?.prompts ?? [];
}

/** Read prompt content and membership from one atomic file publication. */
function readSnapshotFile(libraryPath: string): OfflineLibrarySnapshot | null {
  if (!existsSync(libraryPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(libraryPath, "utf-8")) as unknown;
    if (Array.isArray(parsed)) {
      // Old caches contain content but no evidence of ownership or bookmarks.
      return { schemaVersion: 2, prompts: parseSyncedPromptArray(parsed).prompts, completeScopes: [], lastSync: null };
    }
    if (!parsed || typeof parsed !== "object") return null;
    const snapshot = parsed as Record<string, unknown>;
    const validated = parseSyncedPromptArray(snapshot.prompts);
    if (snapshot.schemaVersion !== 2 || !validated.isArray || validated.invalidCount > 0
      || !Array.isArray(snapshot.completeScopes) || !snapshot.completeScopes.every(isLibrarySource)
      || new Set(snapshot.completeScopes).size !== snapshot.completeScopes.length
      || (snapshot.account !== undefined && (typeof snapshot.account !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.account)))
      || (snapshot.lastSync !== null && (typeof snapshot.lastSync !== "string"
        || !Number.isFinite(Date.parse(snapshot.lastSync))))
      || new Set(validated.prompts.map((prompt) => prompt.id)).size !== validated.prompts.length
      || (snapshot.completeScopes.length > 0 && validated.prompts.some((prompt) => !prompt.sources))) return null;
    return {
      schemaVersion: 2,
      prompts: validated.prompts,
      completeScopes: snapshot.completeScopes as LibrarySource[],
      lastSync: snapshot.lastSync as string | null,
      account: snapshot.account as string | undefined,
    };
  } catch {
    return null;
  }
}

function accountLibraryPath(env: NodeJS.ProcessEnv, account: string): string {
  if (!/^[a-f0-9]{64}$/.test(account)) throw new Error("Invalid library account fingerprint");
  return join(getLibraryDir(env), "accounts", account, "prompts.json");
}

/** The last-used library stays at the original path for offline-only clients. */
function locateLibrary(env: NodeJS.ProcessEnv, account?: string | null) {
  const path = getLibraryPath(env);
  const snapshot = readSnapshotFile(path);
  if (!account || (snapshot && (!snapshot.account || snapshot.account === account))) return { path, snapshot };
  const archivedPath = accountLibraryPath(env, account);
  const archived = readSnapshotFile(archivedPath);
  return archived?.account === account ? { path: archivedPath, snapshot: archived } : { path, snapshot: null };
}

export function getLibraryReadPath(env = process.env, account?: string | null): string {
  return locateLibrary(env, account).path;
}

export function readOfflineLibrarySnapshot(env = process.env, account?: string | null): OfflineLibrarySnapshot | null {
  return locateLibrary(env, account).snapshot;
}

/** Explicit --local search includes already-downloaded content across device accounts. */
export function readDeviceLibrary(env: NodeJS.ProcessEnv, account: string | null): SyncedPrompt[] {
  const accountsDir = join(getLibraryDir(env), "accounts");
  const byId = new Map<string, SyncedPrompt>();
  const current = readSnapshotFile(getLibraryPath(env));
  if (existsSync(accountsDir)) {
    for (const dir of readdirSync(accountsDir, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name === current?.account || !/^[a-f0-9]{64}$/.test(dir.name)) continue;
      const archived = readSnapshotFile(accountLibraryPath(env, dir.name));
      if (archived?.account !== dir.name) continue;
      for (const prompt of archived.prompts) byId.set(prompt.id, prompt);
    }
  }
  for (const prompt of current?.prompts ?? []) byId.set(prompt.id, prompt);
  if (account && account !== current?.account) {
    for (const prompt of readOfflineLibrary(env, account)) byId.set(prompt.id, prompt);
  }
  return [...byId.values()];
}

export function writeOfflineLibrarySnapshot(snapshot: OfflineLibrarySnapshot, env = process.env): void {
  const current = readSnapshotFile(getLibraryPath(env));
  if (current?.account && current.account !== snapshot.account) {
    // Publish the previous account's recoverable copy before replacing the
    // device snapshot. Commands already hold the shared sync/save lock.
    const archivedPath = accountLibraryPath(env, current.account);
    atomicWriteFileSync(archivedPath, JSON.stringify(current), { mode: 0o600 });
    const meta = readSyncMeta(env, current.account);
    if (meta) {
      atomicWriteFileSync(join(dirname(archivedPath), "sync.meta.json"), JSON.stringify(meta), { mode: 0o600 });
    }
  }
  atomicWriteFileSync(getLibraryPath(env), JSON.stringify(snapshot, null, 2), { mode: 0o600 });
}

/** Null means the cache cannot answer this scope completely; it never means an empty scope. */
export async function readOfflineScopes(scopes: LibrarySource[], env = process.env): Promise<SyncedPrompt[] | null> {
  const account = await getLibraryAccount(env);
  const snapshot = readOfflineLibrarySnapshot(env, account);
  if (!snapshot || !account || snapshot.account !== account
    || scopes.some((scope) => !snapshot.completeScopes.includes(scope))) return null;
  return snapshot.prompts.filter((prompt) => scopes.some((scope) => prompt.sources?.includes(scope)));
}

/**
 * Find a prompt by ID in the offline library cache
 */
export function getOfflinePromptById(id: string, env = process.env, account?: string | null): SyncedPrompt | null {
  const prompts = readOfflineLibrary(env, account);
  return prompts.find((prompt) => prompt.id === id) ?? null;
}

/**
 * Get an offline prompt converted to the standard Prompt type
 */
export function getOfflinePromptAsPrompt(id: string, env = process.env, account?: string | null): Prompt | null {
  const offline = getOfflinePromptById(id, env, account);
  if (!offline) return null;
  return toOfflineLibraryPrompt(offline);
}

/**
 * Format the age of the last sync for display
 */
export function formatSyncAge(isoDate: string | undefined | null): string {
  if (!isoDate) return "never";
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return "unknown";
  const ms = Date.now() - date.getTime();
  if (ms < 60000) return "just now";
  if (ms < 3600000) {
    const mins = Math.floor(ms / 60000);
    return `${mins} min ago`;
  }
  if (ms < 86400000) {
    const hours = Math.floor(ms / 3600000);
    return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  }
  const days = Math.floor(ms / 86400000);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/**
 * Check if we can reach the network by attempting a simple fetch.
 * Uses a short timeout to avoid blocking.
 *
 * @param url - URL to check (defaults to API base)
 * @param timeoutMs - Timeout in milliseconds (default 3000)
 * @returns true if online, false if offline or network error
 */
export async function isOnline(
  url = "https://jeffreysprompts.com/api/health",
  timeoutMs = 3000
): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method: "HEAD",
        signal: controller.signal,
      });
      clearTimeout(timeout);
      return response.ok || response.status < 500;
    } catch {
      clearTimeout(timeout);
      return false;
    }
  } catch {
    return false;
  }
}

/**
 * Check if we're offline. Caches result briefly to avoid repeated checks.
 */
let offlineCheckCache: { result: boolean; timestamp: number } | null = null;
const OFFLINE_CHECK_TTL = 10000; // Cache for 10 seconds

export async function checkOffline(): Promise<boolean> {
  const now = Date.now();
  if (offlineCheckCache && now - offlineCheckCache.timestamp < OFFLINE_CHECK_TTL) {
    return offlineCheckCache.result;
  }

  const online = await isOnline();
  offlineCheckCache = { result: !online, timestamp: now };
  return !online;
}

/**
 * Search the offline library by query string
 */
export function searchOfflineLibrary(
  query: string,
  limit = 10
): { prompt: SyncedPrompt; score: number }[] {
  const prompts = readOfflineLibrary();
  if (!prompts.length) return [];

  const queryLower = query.toLowerCase();
  const scored = prompts
    .map((prompt) => {
      let score = 0;

      // Title match (highest weight)
      if (prompt.title.toLowerCase().includes(queryLower)) {
        score += 10;
        if (prompt.title.toLowerCase().startsWith(queryLower)) {
          score += 5;
        }
      }

      // ID match
      if (prompt.id.toLowerCase().includes(queryLower)) {
        score += 8;
      }

      // Description match
      if (prompt.description?.toLowerCase().includes(queryLower)) {
        score += 5;
      }

      // Category match
      if (prompt.category?.toLowerCase().includes(queryLower)) {
        score += 3;
      }

      // Tag match
      if (prompt.tags?.some((tag) => tag.toLowerCase().includes(queryLower))) {
        score += 2;
      }

      // Content match (lowest weight)
      if (prompt.content.toLowerCase().includes(queryLower)) {
        score += 1;
      }

      return { prompt, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return scored;
}

// -----------------------------------------------------------------------------
// Premium Packs Cache (bd-kfuj)
// -----------------------------------------------------------------------------

const SAFE_PACK_ID = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export function isSafePackId(id: string): boolean {
  return SAFE_PACK_ID.test(id);
}

const sha256Hex = (content: string): string => {
  return createHash("sha256").update(content).digest("hex");
};

const readJsonFile = <T>(path: string): T | null => {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
};

export interface CachedPackHistoryEntry {
  version: string;
  hash: string;
  cachedAt: string;
}

export interface CachedPackManifestEntry {
  id: string;
  title: string;
  version: string;
  promptCount: number;
  installed: boolean;
  cachedAt: string;
  hash: string;
  installedAt?: string | null;
  publishedAt?: string | null;
  history?: CachedPackHistoryEntry[];
}

export interface PacksCacheManifest {
  schemaVersion: 1;
  generatedAt: string;
  entries: CachedPackManifestEntry[];
}

export function getPacksDir(env = process.env): string {
  return join(getLibraryDir(env), "packs");
}

export function getPacksManifestPath(env = process.env): string {
  return join(getPacksDir(env), "manifest.json");
}

export function getPackCachePath(packId: string, env = process.env): string {
  if (!isSafePackId(packId)) {
    throw new Error(`Unsafe pack id: ${packId}`);
  }
  return resolveSafeChildPath(getPacksDir(env), `${packId}.json`);
}

export function doesPackCachePayloadExist(packId: string, env = process.env): boolean {
  try {
    const path = getPackCachePath(packId, env);
    return existsSync(path);
  } catch {
    return false;
  }
}

export function isPackCacheHealthy(packId: string, expectedHash: string, env = process.env): boolean {
  if (!expectedHash) return false;
  try {
    const path = getPackCachePath(packId, env);
    if (!existsSync(path)) return false;
    const raw = readFileSync(path, "utf-8");
    return sha256Hex(raw) === expectedHash;
  } catch {
    return false;
  }
}

export function readPacksManifest(env = process.env): PacksCacheManifest | null {
  const path = getPacksManifestPath(env);
  const parsed = readJsonFile<unknown>(path);
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.generatedAt !== "string") return null;
  if (!Array.isArray(obj.entries)) return null;

  // Validate only the fields we rely on (stay permissive to allow forward schema changes).
  const entries: CachedPackManifestEntry[] = [];
  for (const entry of obj.entries) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== "string") continue;
    if (typeof e.title !== "string") continue;
    if (typeof e.version !== "string") continue;
    if (typeof e.promptCount !== "number") continue;
    if (typeof e.installed !== "boolean") continue;
    if (typeof e.cachedAt !== "string") continue;
    if (typeof e.hash !== "string") continue;

    const installedAt =
      e.installedAt === undefined || e.installedAt === null
        ? null
        : typeof e.installedAt === "string"
          ? e.installedAt
          : null;
    const publishedAt =
      e.publishedAt === undefined || e.publishedAt === null
        ? null
        : typeof e.publishedAt === "string"
          ? e.publishedAt
          : null;

    const history: CachedPackHistoryEntry[] | undefined = Array.isArray(e.history)
      ? e.history
          .map((h) => {
            if (!h || typeof h !== "object") return null;
            const hh = h as Record<string, unknown>;
            if (typeof hh.version !== "string") return null;
            if (typeof hh.hash !== "string") return null;
            if (typeof hh.cachedAt !== "string") return null;
            return { version: hh.version, hash: hh.hash, cachedAt: hh.cachedAt };
          })
          .filter(Boolean) as CachedPackHistoryEntry[]
      : undefined;

    entries.push({
      id: e.id,
      title: e.title,
      version: e.version,
      promptCount: e.promptCount,
      installed: e.installed,
      cachedAt: e.cachedAt,
      hash: e.hash,
      installedAt,
      publishedAt,
      ...(history && history.length > 0 ? { history } : {}),
    });
  }

  return {
    schemaVersion: 1,
    generatedAt: obj.generatedAt,
    entries,
  };
}

const writePacksManifest = (manifest: PacksCacheManifest, env = process.env): void => {
  const now = new Date().toISOString();
  const payload: PacksCacheManifest = {
    ...manifest,
    schemaVersion: 1,
    generatedAt: now,
    entries: manifest.entries,
  };
  atomicWriteFileSync(getPacksManifestPath(env), JSON.stringify(payload, null, 2));
};

const createEmptyPacksManifest = (): PacksCacheManifest => ({
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  entries: [],
});

export type CacheWriteResult = { ok: true } | { ok: false; error: string };

/** Preserve the same nested template metadata supplied by the library API. */
function normalizePackPrompt(value: unknown, version: string, created: string): Prompt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const prompt = value as Record<string, unknown>;
  const metadata = prompt.metadata && typeof prompt.metadata === "object" && !Array.isArray(prompt.metadata)
    ? prompt.metadata as Record<string, unknown>
    : {};
  const normalized = normalizeSyncedPrompt({
    ...metadata,
    ...prompt,
    author: typeof prompt.author === "string" && prompt.author.trim() ? prompt.author : undefined,
    version: typeof prompt.version === "number" ? String(prompt.version) : prompt.version ?? version,
    saved_at: created,
  });
  return normalized ? toOfflineLibraryPrompt(normalized) : null;
}

/**
 * Cache an installed pack payload for offline use.
 *
 * We store the full JSON payload as returned by the API, plus a small manifest
 * entry with a SHA-256 hash of the on-disk JSON (integrity check).
 */
export function cachePremiumPack(pack: {
  id: string;
  title: string;
  version?: string | null;
  promptCount?: number | null;
  installedAt?: string | null;
  publishedAt?: string | null;
  prompts?: unknown;
}): CacheWriteResult {
  if (typeof pack.id !== "string" || !isSafePackId(pack.id)) {
    return { ok: false, error: `Unsafe pack id: ${pack.id}` };
  }

  const now = new Date().toISOString();
  // Validate the entire download before replacing a usable offline copy.
  if (typeof pack.title !== "string" || !pack.title.trim() || !Array.isArray(pack.prompts)
    || (pack.version != null && (typeof pack.version !== "string" || !pack.version.trim()))
    || (pack.promptCount != null && (!Number.isSafeInteger(pack.promptCount)
      || pack.promptCount !== pack.prompts.length))) {
    return { ok: false, error: "Pack response has invalid or incomplete prompt contents" };
  }
  const promptIds = new Set<string>();
  for (const value of pack.prompts) {
    const prompt = normalizePackPrompt(value, pack.version ?? "1.0.0", pack.publishedAt || pack.installedAt || now);
    if (!prompt || promptIds.has(prompt.id)) {
      return { ok: false, error: "Pack response contains invalid or duplicate prompts" };
    }
    promptIds.add(prompt.id);
  }
  const content = JSON.stringify(pack, null, 2);
  const hash = sha256Hex(content);

  try {
    atomicWriteFileSync(getPackCachePath(pack.id), content);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Failed to write pack cache" };
  }

  const manifest = readPacksManifest() ?? createEmptyPacksManifest();
  const existingIndex = manifest.entries.findIndex((e) => e.id === pack.id);
  const existing = existingIndex >= 0 ? manifest.entries[existingIndex] : null;

  const version = pack.version ?? existing?.version ?? "unknown";
  const promptCount =
    typeof pack.promptCount === "number"
      ? pack.promptCount
      : Array.isArray(pack.prompts)
        ? pack.prompts.length
        : existing?.promptCount ?? 0;

  let history = existing?.history ? [...existing.history] : [];
  if (existing && (existing.version !== version || existing.hash !== hash)) {
    const last = history.length > 0 ? history[history.length - 1] : null;
    // Avoid duplicating the exact same prior entry.
    if (!last || last.version !== existing.version || last.hash !== existing.hash) {
      history.push({ version: existing.version, hash: existing.hash, cachedAt: existing.cachedAt });
    }
    // Keep history bounded to avoid unbounded growth.
    if (history.length > 10) {
      history = history.slice(history.length - 10);
    }
  }

  const entry: CachedPackManifestEntry = {
    id: pack.id,
    title: pack.title,
    version,
    promptCount,
    installed: true,
    cachedAt: now,
    hash,
    installedAt: pack.installedAt ?? existing?.installedAt ?? null,
    publishedAt: pack.publishedAt ?? existing?.publishedAt ?? null,
    ...(history.length > 0 ? { history } : {}),
  };

  const entries = manifest.entries.slice();
  if (existingIndex >= 0) {
    entries[existingIndex] = entry;
  } else {
    entries.push(entry);
  }

  try {
    writePacksManifest({ ...manifest, entries });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Failed to write packs manifest" };
  }

  return { ok: true };
}

/**
 * Remove cached pack content (used on uninstall).
 * Keeps a small manifest tombstone (installed=false) so we can still show last known version.
 */
export function uncachePremiumPack(packId: string): CacheWriteResult {
  if (!isSafePackId(packId)) {
    return { ok: false, error: `Unsafe pack id: ${packId}` };
  }

  const manifest = readPacksManifest();
  if (!manifest) {
    // Nothing to do.
    return { ok: true };
  }

  const entries = manifest.entries.slice();
  const index = entries.findIndex((e) => e.id === packId);
  if (index >= 0) {
    entries[index] = { ...entries[index], installed: false, cachedAt: new Date().toISOString() };
  }

  // Best-effort file removal (if present).
  try {
    const path = getPackCachePath(packId);
    if (existsSync(path)) {
      unlinkSync(path);
    }
  } catch {
    // Ignore deletion failures (permissions, races). User can still uninstall server-side.
  }

  try {
    writePacksManifest({ ...manifest, entries });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Failed to update packs manifest" };
  }

  return { ok: true };
}

export function getCachedPackEntry(packId: string, env = process.env): CachedPackManifestEntry | null {
  const manifest = readPacksManifest(env);
  if (!manifest) return null;
  return manifest.entries.find((e) => e.id === packId) ?? null;
}

/**
 * Load all cached prompts from installed packs (best-effort, integrity-checked).
 */
export function readCachedPackPrompts(env = process.env): Prompt[] {
  const manifest = readPacksManifest(env);
  const entries = manifest?.entries ?? [];
  if (entries.length === 0) return [];

  const prompts: Prompt[] = [];
  for (const entry of entries) {
    if (!entry.installed) continue;
    let raw: string;
    try {
      const path = getPackCachePath(entry.id, env);
      if (!existsSync(path)) continue;
      raw = readFileSync(path, "utf-8");
    } catch {
      continue;
    }

    if (sha256Hex(raw) !== entry.hash) {
      // Corrupted or manually edited cache; ignore silently.
      continue;
    }

    const parsed = (() => {
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    })();
    if (!parsed || typeof parsed !== "object") continue;
    const obj = parsed as Record<string, unknown>;
    const packVersion = typeof obj.version === "string" ? obj.version : entry.version;
    const packCreated =
      (typeof obj.publishedAt === "string" && obj.publishedAt) ||
      (typeof obj.installedAt === "string" && obj.installedAt) ||
      entry.cachedAt;

    const packPrompts = Array.isArray(obj.prompts) ? obj.prompts : [];
    for (const item of packPrompts) {
      const prompt = normalizePackPrompt(item, packVersion, packCreated);
      if (prompt) prompts.push(prompt);
    }
  }

  return prompts;
}

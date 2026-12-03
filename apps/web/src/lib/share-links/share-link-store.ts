import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "crypto";
import { z } from "zod";
import {
  shareCollectionSchema,
  shareWorkflowSchema,
  type ShareCollection,
  type ShareWorkflow,
} from "./share-content";

export type ShareContentType = "prompt" | "bundle" | "workflow" | "collection";

// Password hashing configuration
// Using PBKDF2-SHA256 with 100,000 iterations (OWASP recommended minimum)
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_KEY_LENGTH = 32; // 256 bits
const SALT_LENGTH = 16; // 128 bits

export interface ShareLink {
  id: string;
  userId?: string | null;
  contentType: ShareContentType;
  contentId: string;
  collection?: ShareCollection | null;
  workflow?: ShareWorkflow | null;
  linkCode: string;
  passwordHash?: string | null;
  expiresAt?: string | null;
  viewCount: number;
  isActive: boolean;
  createdAt: string;
}

export interface ShareLinkView {
  id: string;
  linkId: string;
  viewerId?: string | null;
  ipHash?: string | null;
  userAgent?: string | null;
  viewedAt: string;
}

interface MemoryShareLinkState {
  links: Map<string, ShareLink>;
  linksByCode: Map<string, string>;
  views: Map<string, ShareLinkView[]>;
  order: string[];
}

const STORE_KEY = "__jfp_share_link_store__";
const CODE_LENGTH = 12;
const MAX_CODE_ATTEMPTS = 10;
const MAX_VIEWS_PER_LINK = 1000;
const MAX_LINKS_IN_MEMORY = 50000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

function getStore(): MemoryShareLinkState {
  const globalStore = globalThis as typeof globalThis & {
    [STORE_KEY]?: MemoryShareLinkState;
  };

  if (!globalStore[STORE_KEY]) {
    globalStore[STORE_KEY] = {
      links: new Map(),
      linksByCode: new Map(),
      views: new Map(),
      order: [],
    };
  }

  return globalStore[STORE_KEY];
}

function touchLink(store: MemoryShareLinkState, linkId: string) {
  store.order = [linkId, ...store.order.filter((id) => id !== linkId)];
}

function evictOldestLinksIfNeeded(store: MemoryShareLinkState): void {
  if (store.links.size < MAX_LINKS_IN_MEMORY) return;

  const numToRemove = Math.ceil(MAX_LINKS_IN_MEMORY * 0.1);
  for (let i = 0; i < numToRemove; i++) {
    const oldestId = store.order.pop();
    if (oldestId) {
      const link = store.links.get(oldestId);
      if (link) {
        store.linksByCode.delete(link.linkCode);
      }
      store.links.delete(oldestId);
      store.views.delete(oldestId);
    }
  }
}

/**
 * Generate a cryptographically secure link code.
 * Uses randomBytes with rejection sampling to prevent modulo bias.
 *
 * Security note: Simple `byte % charSetLength` creates modulo bias when
 * 256 doesn't divide evenly by the character set length (57 chars here).
 * This would make some characters ~3% more likely than others.
 * Rejection sampling ensures uniform distribution.
 */
function createLinkCode(): string {
  const charSetLength = CODE_CHARS.length; // 57
  // Maximum byte value that divides evenly: floor(256 / 57) * 57 = 228
  // Values 0-227 are unbiased, 228-255 would cause bias
  const maxUnbiasedValue = Math.floor(256 / charSetLength) * charSetLength;

  let code = "";
  while (code.length < CODE_LENGTH) {
    // Generate extra bytes to account for rejected values
    const bytesNeeded = (CODE_LENGTH - code.length) * 2;
    const bytes = randomBytes(bytesNeeded);
    for (const byte of bytes) {
      if (code.length >= CODE_LENGTH) break;
      // Rejection sampling: only use bytes in unbiased range
      if (byte < maxUnbiasedValue) {
        code += CODE_CHARS[byte % charSetLength];
      }
    }
  }
  return code;
}

function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Hash a password using PBKDF2-SHA256 with random salt.
 * Returns format: "salt:hash" where both are hex-encoded.
 *
 * Security properties:
 * - Random 128-bit salt prevents rainbow table attacks
 * - 100,000 iterations provides computational resistance
 * - PBKDF2 is NIST-approved for password hashing
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_LENGTH);
  const hash = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEY_LENGTH, "sha256");
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

/**
 * Verify a password against a stored hash using constant-time comparison.
 *
 * Security properties:
 * - Uses timingSafeEqual to prevent timing attacks
 * - Handles both new (salt:hash) and legacy (plain SHA256) formats
 * - Returns true if no password is required (hash is null/undefined)
 */
export function verifyPassword(password: string, hash: string | null | undefined): boolean {
  // Constant-time branch: always compute a hash to prevent timing attacks
  // that could reveal whether a share link has a password set
  if (!hash) {
    // Dummy hash computation to match timing of password-protected case
    const dummySalt = Buffer.alloc(SALT_LENGTH, 0);
    pbkdf2Sync(password || "dummy", dummySalt, PBKDF2_ITERATIONS, PBKDF2_KEY_LENGTH, "sha256");
    return true;
  }

  // Check if this is the new salt:hash format
  if (hash.includes(":")) {
    const [saltHex, storedHashHex] = hash.split(":");
    const salt = Buffer.from(saltHex, "hex");
    const storedHash = Buffer.from(storedHashHex, "hex");

    const computedHash = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEY_LENGTH, "sha256");

    // Constant-time comparison prevents timing attacks
    if (storedHash.length !== computedHash.length) {
      return false;
    }
    return timingSafeEqual(storedHash, computedHash);
  }

  // Legacy format: plain SHA256 (for backwards compatibility with existing links)
  // Note: New links should always use the salt:hash format
  const legacyHash = hashValue(password);
  const storedBuffer = Buffer.from(hash, "hex");
  const computedBuffer = Buffer.from(legacyHash, "hex");

  if (storedBuffer.length !== computedBuffer.length) {
    return false;
  }
  return timingSafeEqual(storedBuffer, computedBuffer);
}

interface CreateShareLinkInput {
  userId?: string | null;
  contentType: ShareContentType;
  contentId: string;
  collection?: ShareCollection | null;
  workflow?: ShareWorkflow | null;
  password?: string | null;
  expiresAt?: string | null;
}

interface ShareLinkFilters {
  userId?: string | null;
  includeInactive?: boolean;
}

interface UpdateShareLinkInput {
  code: string;
  userId: string;
  password?: string | null;
  expiresAt?: string | null;
}

interface StoredSettings {
  code: string;
  userId: string;
  passwordHash?: string | null;
  expiresAt?: string | null;
}

interface RecordShareLinkViewInput {
  code: string;
  // The hash that the caller checked. A concurrent password change must not
  // let a request authorized against an old snapshot disclose the content.
  expectedPasswordHash: string | null;
  viewerId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

interface ShareLinkBackend {
  create(link: ShareLink): Promise<boolean>;
  get(code: string): Promise<ShareLink | null>;
  list(filters: ShareLinkFilters): Promise<ShareLink[]>;
  update(input: StoredSettings): Promise<ShareLink | null>;
  revoke(code: string, userId: string): Promise<ShareLink | null>;
  recordView(input: RecordShareLinkViewInput): Promise<ShareLink | null>;
}

export class ShareLinkStoreUnavailableError extends Error {
  constructor() {
    super("Sharing is temporarily unavailable. Please try again later.");
    this.name = "ShareLinkStoreUnavailableError";
  }
}

function makeView(input: RecordShareLinkViewInput, linkId: string): ShareLinkView {
  return {
    id: crypto.randomUUID(),
    linkId,
    viewerId: input.viewerId ?? null,
    ipHash: input.ip ? hashValue(input.ip) : null,
    userAgent: input.userAgent?.slice(0, 1024) ?? null,
    viewedAt: new Date().toISOString(),
  };
}

function matchesFilters(link: ShareLink, filters: ShareLinkFilters): boolean {
  return (filters.includeInactive || link.isActive)
    && (!filters.userId || link.userId === filters.userId);
}

/** Local development only: all persistent operations use Redis when configured. */
class MemoryShareLinkBackend implements ShareLinkBackend {
  async create(link: ShareLink): Promise<boolean> {
    const store = getStore();
    if (store.linksByCode.has(link.linkCode)) return false;
    evictOldestLinksIfNeeded(store);
    store.links.set(link.id, structuredClone(link));
    store.linksByCode.set(link.linkCode, link.id);
    store.views.set(link.id, []);
    touchLink(store, link.id);
    return true;
  }

  async get(code: string): Promise<ShareLink | null> {
    const store = getStore();
    const id = store.linksByCode.get(code);
    const link = id ? store.links.get(id) : undefined;
    return link ? structuredClone(link) : null;
  }

  async list(filters: ShareLinkFilters): Promise<ShareLink[]> {
    const store = getStore();
    return store.order
      .map((id) => store.links.get(id))
      .filter((link): link is ShareLink => Boolean(link && matchesFilters(link, filters)))
      .map((link) => structuredClone(link));
  }

  async update(input: StoredSettings): Promise<ShareLink | null> {
    const store = getStore();
    const id = store.linksByCode.get(input.code);
    const link = id ? store.links.get(id) : undefined;
    if (!link?.isActive || !input.userId || link.userId !== input.userId) return null;
    if (input.passwordHash !== undefined) link.passwordHash = input.passwordHash;
    if (input.expiresAt !== undefined) link.expiresAt = input.expiresAt;
    touchLink(store, link.id);
    return structuredClone(link);
  }

  async revoke(code: string, userId: string): Promise<ShareLink | null> {
    const store = getStore();
    const id = store.linksByCode.get(code);
    const link = id ? store.links.get(id) : undefined;
    if (!link?.isActive || !userId || link.userId !== userId) return null;
    link.isActive = false;
    touchLink(store, link.id);
    return structuredClone(link);
  }

  async recordView(input: RecordShareLinkViewInput): Promise<ShareLink | null> {
    const store = getStore();
    const id = store.linksByCode.get(input.code);
    const link = id ? store.links.get(id) : undefined;
    if (!link?.isActive || (link.passwordHash ?? null) !== input.expectedPasswordHash) return null;
    if (link.expiresAt && !(Date.parse(link.expiresAt) > Date.now())) return null;
    const views = store.views.get(link.id) ?? [];
    views.push(makeView(input, link.id));
    if (views.length > MAX_VIEWS_PER_LINK) views.splice(0, views.length - MAX_VIEWS_PER_LINK);
    store.views.set(link.id, views);
    link.viewCount += 1;
    return structuredClone(link);
  }
}

const REDIS_TIMEOUT_MS = 2_000;
// Hash tags keep all keys used together in one Redis Cluster slot.
const REDIS_PREFIX = "jfp:{share-links:v1}:";
const LINK_PREFIX = `${REDIS_PREFIX}link:`;
const ALL_LINKS_KEY = `${REDIS_PREFIX}all`;

const storedLinkSchema = z.object({
  id: z.string().min(1),
  userId: z.string().nullable(),
  contentType: z.enum(["prompt", "bundle", "workflow", "collection"]),
  contentId: z.string().min(1),
  collection: shareCollectionSchema.nullable().optional(),
  // Lua cjson re-encodes empty arrays as objects. Keep the immutable workflow
  // encoded separately so valid whenToUse: [] survives views/settings changes.
  workflow: z.string().transform(raw => shareWorkflowSchema.parse(JSON.parse(raw))).nullable().optional(),
  linkCode: z.string().regex(/^[A-Za-z0-9]{12}$/),
  passwordHash: z.string().nullable(),
  expiresAt: z.string().nullable(),
  expiresAtMs: z.number().finite().nullable(),
  viewCount: z.number().int().nonnegative(),
  isActive: z.boolean(),
  createdAt: z.string(),
});

function decodeLink(raw: unknown, code: string): ShareLink | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw new ShareLinkStoreUnavailableError();
  try {
    const { expiresAtMs, ...link } = storedLinkSchema.parse(JSON.parse(raw));
    if (
      link.linkCode !== code
      || !Number.isFinite(Date.parse(link.createdAt))
      || (link.expiresAt === null ? expiresAtMs !== null : Date.parse(link.expiresAt) !== expiresAtMs)
      || !Number.isSafeInteger(link.viewCount)
      || (link.contentType === "collection" ? !link.collection : Boolean(link.collection))
      || (link.contentType !== "workflow" && Boolean(link.workflow))
    ) throw new ShareLinkStoreUnavailableError();
    return link;
  } catch {
    throw new ShareLinkStoreUnavailableError();
  }
}

function ownerIndex(userId?: string | null): string {
  return userId ? `${REDIS_PREFIX}owner:${hashValue(userId)}` : ALL_LINKS_KEY;
}

// Persist the record and both indexes in a single operation. Only a genuine
// code collision is retried; ambiguous network failures must never retry writes.
// Redis script errors do not roll back earlier writes, so preflight key types.
const CREATE_SCRIPT = `
local expectedTypes = {'string', 'zset', 'zset'}
for index = 1, #KEYS do
  local keyType = redis.call('TYPE', KEYS[index]).ok
  if keyType ~= 'none' and keyType ~= expectedTypes[index] then
    return redis.error_reply('Invalid share storage key type')
  end
end
if redis.call('EXISTS', KEYS[1]) ~= 0 then return 0 end
redis.call('SET', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3])
if KEYS[3] ~= KEYS[2] then redis.call('ZADD', KEYS[3], ARGV[2], ARGV[3]) end
return 1
`;

const UPDATE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local link = cjson.decode(raw)
if not link.isActive or ARGV[1] == '' or link.userId ~= ARGV[1] then return nil end
for index = 2, #KEYS do
  local keyType = redis.call('TYPE', KEYS[index]).ok
  if keyType ~= 'none' and keyType ~= 'zset' then
    return redis.error_reply('Invalid share storage index type')
  end
end
if ARGV[2] == 'revoke' then
  link.isActive = false
else
  local changes = cjson.decode(ARGV[2])
  if changes.passwordHash ~= nil then link.passwordHash = changes.passwordHash end
  if changes.expiresAt ~= nil then
    link.expiresAt = changes.expiresAt
    link.expiresAtMs = changes.expiresAtMs
  end
end
local updated = cjson.encode(link)
redis.call('SET', KEYS[1], updated)
redis.call('ZADD', KEYS[2], ARGV[3], link.linkCode)
if KEYS[3] ~= KEYS[2] then redis.call('ZADD', KEYS[3], ARGV[3], link.linkCode) end
return updated
`;

// Check expiry using Redis time: an application timestamp can go stale in transit.
const VIEW_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local link = cjson.decode(raw)
if not link.isActive then return nil end
local passwordHash = link.passwordHash == cjson.null and '' or link.passwordHash
if passwordHash ~= ARGV[1] then return nil end
local serverTime = redis.call('TIME')
local nowMs = tonumber(serverTime[1]) * 1000 + math.floor(tonumber(serverTime[2]) / 1000)
if link.expiresAtMs ~= cjson.null and link.expiresAtMs <= nowMs then return nil end
local viewsType = redis.call('TYPE', KEYS[2]).ok
if viewsType ~= 'none' and viewsType ~= 'list' then
  return redis.error_reply('Invalid share view storage type')
end
link.viewCount = link.viewCount + 1
local view = cjson.decode(ARGV[2])
view.linkId = link.id
local updated = cjson.encode(link)
redis.call('SET', KEYS[1], updated)
redis.call('LPUSH', KEYS[2], cjson.encode(view))
redis.call('LTRIM', KEYS[2], 0, tonumber(ARGV[3]) - 1)
return updated
`;

class RedisShareLinkBackend implements ShareLinkBackend {
  private endpoint: string | null = null;
  private token: string;

  constructor(url: string | undefined, token: string | undefined) {
    this.token = token?.trim() ?? "";
    if (url && this.token) {
      try {
        const parsed = new URL(url.trim());
        if (parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
          this.endpoint = parsed.toString().replace(/\/+$/, "");
        }
      } catch {
        // Partial or invalid configuration is unavailable, never memory mode.
      }
    }
  }

  private async command(args: Array<string | number>): Promise<unknown> {
    if (!this.endpoint) throw new ShareLinkStoreUnavailableError();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) throw new ShareLinkStoreUnavailableError();
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || "error" in payload || !("result" in payload)) {
        throw new ShareLinkStoreUnavailableError();
      }
      return payload.result;
    } catch {
      throw new ShareLinkStoreUnavailableError();
    } finally {
      clearTimeout(timeout);
    }
  }

  async create(link: ShareLink): Promise<boolean> {
    const record = {
      ...link,
      ...(link.workflow ? { workflow: JSON.stringify(link.workflow) } : {}),
      expiresAtMs: link.expiresAt ? Date.parse(link.expiresAt) : null,
    };
    const result = await this.command([
      "EVAL", CREATE_SCRIPT, 3, LINK_PREFIX + link.linkCode, ALL_LINKS_KEY, ownerIndex(link.userId),
      JSON.stringify(record), Date.now(), link.linkCode,
    ]);
    if (result !== 0 && result !== 1) throw new ShareLinkStoreUnavailableError();
    return result === 1;
  }

  async get(code: string): Promise<ShareLink | null> {
    return decodeLink(await this.command(["GET", LINK_PREFIX + code]), code);
  }

  async list(filters: ShareLinkFilters): Promise<ShareLink[]> {
    const codes = await this.command(["ZREVRANGE", ownerIndex(filters.userId), 0, -1]);
    if (!Array.isArray(codes) || !codes.every((code) => typeof code === "string" && /^[A-Za-z0-9]{12}$/.test(code))) {
      throw new ShareLinkStoreUnavailableError();
    }
    const links: ShareLink[] = [];
    // Bounded MGET batches avoid a single oversized Redis command.
    for (let offset = 0; offset < codes.length; offset += 100) {
      const batch = codes.slice(offset, offset + 100) as string[];
      const rows = await this.command(["MGET", ...batch.map((code) => LINK_PREFIX + code)]);
      if (!Array.isArray(rows) || rows.length !== batch.length) throw new ShareLinkStoreUnavailableError();
      rows.forEach((row, index) => {
        const link = decodeLink(row, batch[index]);
        if (link && matchesFilters(link, filters)) links.push(link);
      });
    }
    return links;
  }

  async update(input: StoredSettings): Promise<ShareLink | null> {
    const changes: Record<string, unknown> = {};
    if (input.passwordHash !== undefined) changes.passwordHash = input.passwordHash;
    if (input.expiresAt !== undefined) {
      changes.expiresAt = input.expiresAt;
      changes.expiresAtMs = input.expiresAt ? Date.parse(input.expiresAt) : null;
    }
    return decodeLink(await this.command([
      "EVAL", UPDATE_SCRIPT, 3, LINK_PREFIX + input.code, ALL_LINKS_KEY, ownerIndex(input.userId),
      input.userId, JSON.stringify(changes), Date.now(),
    ]), input.code);
  }

  async revoke(code: string, userId: string): Promise<ShareLink | null> {
    return decodeLink(await this.command([
      "EVAL", UPDATE_SCRIPT, 3, LINK_PREFIX + code, ALL_LINKS_KEY, ownerIndex(userId),
      userId, "revoke", Date.now(),
    ]), code);
  }

  async recordView(input: RecordShareLinkViewInput): Promise<ShareLink | null> {
    return decodeLink(await this.command([
      "EVAL", VIEW_SCRIPT, 2, LINK_PREFIX + input.code, `${REDIS_PREFIX}views:${input.code}`,
      input.expectedPasswordHash ?? "", JSON.stringify(makeView(input, "")), MAX_VIEWS_PER_LINK,
    ]), input.code);
  }
}

/** Independent clients share persistent data; only absent configuration uses memory. */
export function createShareLinkStore(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
}) {
  const backend: ShareLinkBackend = config.url === undefined && config.token === undefined
    ? new MemoryShareLinkBackend()
    : new RedisShareLinkBackend(config.url, config.token);

  return {
    async createShareLink(input: CreateShareLinkInput): Promise<ShareLink> {
      const collection = input.contentType === "collection"
        ? shareCollectionSchema.parse(input.collection)
        : undefined;
      if (input.contentType !== "collection" && input.collection != null) {
        throw new Error("Only collection shares may include a prompt selection.");
      }
      if (input.contentType !== "workflow" && input.workflow != null) {
        throw new Error("Only workflow shares may include a workflow definition.");
      }
      const workflow = input.workflow == null ? undefined : shareWorkflowSchema.parse(input.workflow);
      const link: ShareLink = {
        id: crypto.randomUUID(),
        userId: input.userId ?? null,
        contentType: input.contentType,
        contentId: input.contentId,
        ...(collection ? { collection } : {}),
        ...(workflow ? { workflow } : {}),
        linkCode: "",
        passwordHash: input.password ? hashPassword(input.password) : null,
        expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
        viewCount: 0,
        isActive: true,
        createdAt: new Date().toISOString(),
      };
      for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        link.linkCode = createLinkCode();
        if (await backend.create(link)) return link;
      }
      throw new ShareLinkStoreUnavailableError();
    },
    getShareLinkByCode: (code: string) => backend.get(code),
    listShareLinks: (filters: ShareLinkFilters = {}) => backend.list(filters),
    updateShareLinkSettings: (input: UpdateShareLinkInput) => backend.update({
      code: input.code,
      userId: input.userId,
      passwordHash: input.password === undefined ? undefined : input.password ? hashPassword(input.password) : null,
      expiresAt: input.expiresAt === undefined ? undefined : input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
    }),
    revokeShareLink: (code: string, userId: string) => backend.revoke(code, userId),
    recordShareLinkView: (input: RecordShareLinkViewInput) => backend.recordView(input),
  };
}

export const {
  createShareLink,
  getShareLinkByCode,
  listShareLinks,
  updateShareLinkSettings,
  revokeShareLink,
  recordShareLinkView,
} = createShareLinkStore();

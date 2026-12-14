import { createHash } from "node:crypto";
import { z } from "zod";

export type RatingValue = "up" | "down";

export const RATING_CONTENT_TYPES = [
  "prompt", "community-prompt", "bundle", "workflow", "collection", "skill",
] as const;

export type RatingContentType = (typeof RATING_CONTENT_TYPES)[number];

export function isRatingContentType(value: string): value is RatingContentType {
  return RATING_CONTENT_TYPES.includes(value as RatingContentType);
}

export interface ContentRating {
  id: string;
  contentType: RatingContentType;
  contentId: string;
  userId: string;
  value: RatingValue;
  createdAt: string;
  updatedAt: string;
}

export interface RatingSummary {
  contentType: RatingContentType;
  contentId: string;
  upvotes: number;
  downvotes: number;
  total: number;
  approvalRate: number; // 0-100
  lastUpdated: string | null; // Latest vote mutation; null when no votes remain.
}

interface RatingStore {
  ratings: Map<string, ContentRating>;
  order: string[];
  contentUpdatedAt: Map<string, string>;
  clientVoteOwners: Map<string, string>;
  voteFingerprints: Map<string, string>;
}

const STORE_KEY = "__jfp_rating_store__";
const MAX_RATINGS_IN_MEMORY = 100000;

function getStore(): RatingStore {
  const globalStore = globalThis as typeof globalThis & {
    [STORE_KEY]?: RatingStore;
  };

  if (!globalStore[STORE_KEY]) {
    globalStore[STORE_KEY] = {
      ratings: new Map(),
      order: [],
      contentUpdatedAt: new Map(),
      clientVoteOwners: new Map(),
      voteFingerprints: new Map(),
    };
  }

  const store = globalStore[STORE_KEY];
  // Preserve already-loaded ratings across a development module reload.
  store.contentUpdatedAt ??= new Map();
  store.clientVoteOwners ??= new Map();
  store.voteFingerprints ??= new Map();
  return store;
}

function makeRatingKey(input: {
  contentType: RatingContentType;
  contentId: string;
  userId: string;
}) {
  return JSON.stringify([input.contentType, input.contentId, input.userId]);
}

function makeContentKey(input: RatingTarget): string {
  return JSON.stringify([input.contentType, input.contentId]);
}

function touchRating(store: RatingStore, ratingId: string) {
  store.order = [ratingId, ...store.order.filter((id) => id !== ratingId)];
}

function releaseMemoryFingerprint(store: RatingStore, ratingId: string): void {
  const clientKey = store.voteFingerprints.get(ratingId);
  if (clientKey) store.clientVoteOwners.delete(clientKey);
  store.voteFingerprints.delete(ratingId);
}

function evictOldestRatingsIfNeeded(store: RatingStore): void {
  if (store.ratings.size <= MAX_RATINGS_IN_MEMORY) return;

  // order is newest first, pop from end
  const numToRemove = Math.ceil(MAX_RATINGS_IN_MEMORY * 0.1);
  const affectedContent = new Set<string>();
  for (let i = 0; i < numToRemove; i++) {
    const oldestId = store.order.pop();
    if (oldestId) {
      const rating = store.ratings.get(oldestId);
      if (rating) affectedContent.add(makeContentKey(rating));
      store.ratings.delete(oldestId);
      releaseMemoryFingerprint(store, oldestId);
    }
  }
  // Timestamp metadata must stay bounded with the ratings it describes.
  for (const rating of store.ratings.values()) affectedContent.delete(makeContentKey(rating));
  for (const key of affectedContent) store.contentUpdatedAt.delete(key);
}

function getMemoryUserRating(input: {
  contentType: RatingContentType;
  contentId: string;
  userId: string;
}): RatingValue | null {
  const store = getStore();
  const key = makeRatingKey(input);
  return store.ratings.get(key)?.value ?? null;
}

function listMemoryRatingsForContent(input: {
  contentType: RatingContentType;
  contentId: string;
}): ContentRating[] {
  const store = getStore();
  return store.order
    .map((id) => store.ratings.get(id))
    .filter((rating): rating is ContentRating => Boolean(rating))
    .filter((rating) => rating.contentType === input.contentType && rating.contentId === input.contentId);
}

function getMemoryRatingSummary(input: {
  contentType: RatingContentType;
  contentId: string;
}): RatingSummary {
  const ratings = listMemoryRatingsForContent(input);
  const upvotes = ratings.filter((rating) => rating.value === "up").length;
  const downvotes = ratings.filter((rating) => rating.value === "down").length;
  const total = upvotes + downvotes;
  const approvalRate = total === 0 ? 0 : Math.round((upvotes / total) * 100);
  const lastUpdated = total === 0
    ? null
    : getStore().contentUpdatedAt.get(makeContentKey(input)) ?? ratings[0]?.updatedAt ?? null;

  return {
    contentType: input.contentType,
    contentId: input.contentId,
    upvotes,
    downvotes,
    total,
    approvalRate,
    lastUpdated,
  };
}

function submitMemoryRating(input: RatingSubmission): { rating: ContentRating; summary: RatingSummary } {
  const store = getStore();
  const key = makeRatingKey(input);
  const existing = store.ratings.get(key);
  const clientKey = input.clientFingerprint
    ? JSON.stringify([input.contentType, input.contentId, input.clientFingerprint]) : null;
  const clientOwner = clientKey ? store.clientVoteOwners.get(clientKey) : undefined;
  if (!existing && clientOwner) throw new RatingVoteConflictError();

  const now = new Date().toISOString();

  const rating: ContentRating = existing
    ? { ...existing, value: input.value, updatedAt: now }
    : {
        id: key,
        contentType: input.contentType,
        contentId: input.contentId,
        userId: input.userId,
        value: input.value,
        createdAt: now,
        updatedAt: now,
      };

  store.ratings.set(key, rating);
  // Retain the first admission fingerprint across network changes. It never
  // becomes an alternate ownership credential or blocks an existing owner.
  if (clientKey && !clientOwner && !store.voteFingerprints.has(key)) {
    store.clientVoteOwners.set(clientKey, key);
    store.voteFingerprints.set(key, clientKey);
  }
  store.contentUpdatedAt.set(makeContentKey(input), now);
  touchRating(store, key);
  evictOldestRatingsIfNeeded(store);

  return {
    rating,
    summary: getMemoryRatingSummary({ contentType: input.contentType, contentId: input.contentId }),
  };
}

function removeMemoryRating(input: UserRatingTarget): { rating: null; summary: RatingSummary } {
  const store = getStore();
  const key = makeRatingKey(input);
  if (store.ratings.delete(key)) {
    releaseMemoryFingerprint(store, key);
    store.order = store.order.filter((id) => id !== key);
    store.contentUpdatedAt.set(makeContentKey(input), new Date().toISOString());
  }
  const summary = getMemoryRatingSummary(input);
  if (summary.total === 0) store.contentUpdatedAt.delete(makeContentKey(input));
  return { rating: null, summary };
}

type RatingTarget = Pick<ContentRating, "contentType" | "contentId">;
type UserRatingTarget = RatingTarget & Pick<ContentRating, "userId">;
type RatingSubmission = UserRatingTarget & Pick<ContentRating, "value"> & { clientFingerprint?: string };

export class RatingVoteConflictError extends Error {
  constructor() {
    super("A rating is already recorded for this browser and network. Use the original session to change or remove it.");
    this.name = "RatingVoteConflictError";
  }
}

export class RatingStoreUnavailableError extends Error {
  constructor() {
    super("Ratings are temporarily unavailable. Please try again later.");
    this.name = "RatingStoreUnavailableError";
  }
}

const ratingSchema = z.object({
  id: z.string(),
  contentType: z.enum(RATING_CONTENT_TYPES),
  contentId: z.string(),
  userId: z.string(),
  value: z.enum(["up", "down"]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function contentKey(input: RatingTarget): string {
  return `jfp:ratings:v1:${hash(makeContentKey(input))}`;
}

function clientOwnersKey(input: RatingTarget): string {
  // Hash-tag the full legacy key so the companion index shares its Redis
  // Cluster slot without moving or recreating any existing ratings.
  return `jfp:rating-clients:{${contentKey(input)}}`;
}

function voteField(userId: string): string {
  return `vote:${hash(userId)}`;
}

function decodeRating(value: unknown, input: UserRatingTarget): ContentRating | null {
  if (value === null) return null;
  try {
    if (typeof value !== "string") throw new Error("Invalid rating");
    const rating = ratingSchema.parse(JSON.parse(value));
    if (rating.contentType !== input.contentType || rating.contentId !== input.contentId ||
        rating.userId !== input.userId || rating.id !== makeRatingKey(input)) {
      throw new Error("Rating identity mismatch");
    }
    return rating;
  } catch {
    throw new RatingStoreUnavailableError();
  }
}

function decodeSummary(value: unknown, input: RatingTarget): RatingSummary {
  if (!Array.isArray(value) || value.length !== 3) throw new RatingStoreUnavailableError();
  if (value.some((field) => field === null) && !value.every((field) => field === null)) {
    throw new RatingStoreUnavailableError();
  }
  const counts = value.slice(0, 2).map((count) => {
    if (count === null) return 0;
    if (typeof count !== "string" || !/^\d+$/.test(count)) throw new RatingStoreUnavailableError();
    const parsed = Number(count);
    if (!Number.isSafeInteger(parsed)) throw new RatingStoreUnavailableError();
    return parsed;
  });
  const [upvotes, downvotes] = counts;
  const total = upvotes + downvotes;
  const lastUpdated = value[2];
  if (!Number.isSafeInteger(total) ||
      (total > 0 ? !z.iso.datetime().safeParse(lastUpdated).success : lastUpdated !== null)) {
    throw new RatingStoreUnavailableError();
  }
  return {
    ...input, upvotes, downvotes, total,
    approvalRate: total === 0 ? 0 : Math.round((upvotes / total) * 100),
    lastUpdated: lastUpdated as string | null,
  };
}

// The vote and its counters live in one Redis hash. A single script serializes
// setting, changing and removing votes across instances without read/modify/write
// races. The companion index suppresses duplicate admissions after cookie resets.
// Ownership comes only from the signed user ID, never a client fingerprint.
// Validate everything before writes: Redis script errors do not roll back writes.
const MUTATE_RATING_SCRIPT = `
local function validTimestamp(value)
  if type(value) ~= 'string' then return false end
  local year, month, day, hour, minute, second = string.match(value,
    '^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.%d%d%dZ$')
  if not year then return false end
  year, month, day = tonumber(year), tonumber(month), tonumber(day)
  hour, minute, second = tonumber(hour), tonumber(minute), tonumber(second)
  if month < 1 or month > 12 or hour > 23 or minute > 59 or second > 59 then return false end
  local days = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
  if year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0) then days[2] = 29 end
  return day >= 1 and day <= days[month]
end
local function counter(value)
  if type(value) ~= 'string' or not string.match(value, '^%d+$') then return nil end
  local number = tonumber(value)
  if not number or number > 9007199254740991 then return nil end
  return number
end
local keyType = redis.call('TYPE', KEYS[1]).ok
local clientsType = redis.call('TYPE', KEYS[2]).ok
if (keyType ~= 'none' and keyType ~= 'hash') or
    (clientsType ~= 'none' and clientsType ~= 'hash') then
  return redis.error_reply('Invalid rating storage type')
end
local stats = redis.call('HMGET', KEYS[1], 'upvotes', 'downvotes', 'lastUpdated')
local up = keyType == 'none' and 0 or counter(stats[1])
local down = keyType == 'none' and 0 or counter(stats[2])
if not up or not down or up + down > 9007199254740991 or
    (keyType == 'hash' and (up + down == 0 or not validTimestamp(stats[3]))) then
  return redis.error_reply('Invalid rating counters')
end
if keyType == 'hash' and redis.call('HLEN', KEYS[1]) ~= up + down + 3 then
  return redis.error_reply('Rating counts do not match stored votes')
end
local clientsLength = redis.call('HLEN', KEYS[2])
if clientsLength % 2 ~= 0 or clientsLength > 2 * (up + down) then
  return redis.error_reply('Invalid rating client ownership index')
end
local operation = ARGV[3]
if operation ~= 'submit' and operation ~= 'remove' then
  return redis.error_reply('Invalid rating operation')
end
local rating = cjson.decode(ARGV[2])
if not validTimestamp(rating.updatedAt) or
    (operation == 'submit' and not validTimestamp(rating.createdAt)) then
  return redis.error_reply('Invalid rating timestamp')
end
local previous = redis.call('HGET', KEYS[1], ARGV[1])
local originalFingerprint = redis.call('HGET', KEYS[2], ARGV[1])
if originalFingerprint and (not previous or originalFingerprint == '' or
    redis.call('HGET', KEYS[2], 'client:' .. originalFingerprint) ~= ARGV[1]) then
  return redis.error_reply('Invalid rating client owner')
end
local fingerprint = ARGV[4]
local clientOwner = fingerprint ~= '' and redis.call('HGET', KEYS[2], 'client:' .. fingerprint) or false
if clientOwner and (#clientOwner ~= 69 or not string.match(clientOwner, '^vote:%x+$') or
    redis.call('HGET', KEYS[2], clientOwner) ~= fingerprint or
    not redis.call('HGET', KEYS[1], clientOwner)) then
  return redis.error_reply('Invalid rating client owner')
end
if operation == 'submit' and not previous and clientOwner then return 'already_voted' end
if previous then
  local old = cjson.decode(previous)
  if old.id ~= rating.id or old.userId ~= rating.userId or
      old.contentType ~= rating.contentType or old.contentId ~= rating.contentId or
      not validTimestamp(old.createdAt) or not validTimestamp(old.updatedAt) then
    return redis.error_reply('Invalid previous rating')
  end
  if old.value == 'up' then up = up - 1
  elseif old.value == 'down' then down = down - 1
  else return redis.error_reply('Invalid previous rating') end
  rating.createdAt = old.createdAt
end
if up < 0 or down < 0 then return redis.error_reply('Invalid rating counters') end
if operation == 'remove' then
  -- Replayed removals and callers without a vote are read-only. Do not change
  -- another owner's record or its lastUpdated timestamp.
  if not previous then return {false, stats[1], stats[2], stats[3]} end
  if up + down == 0 then
    -- The hash-length invariant guarantees that only this caller's vote and
    -- its three summary fields remain. Restore the canonical unrated state.
    redis.call('DEL', KEYS[1], KEYS[2])
    return {false, false, false, false}
  end
  redis.call('HDEL', KEYS[1], ARGV[1])
  if originalFingerprint then redis.call('HDEL', KEYS[2], ARGV[1], 'client:' .. originalFingerprint) end
  redis.call('HSET', KEYS[1], 'upvotes', string.format('%.0f', up),
    'downvotes', string.format('%.0f', down), 'lastUpdated', rating.updatedAt)
  return {false, string.format('%.0f', up), string.format('%.0f', down), rating.updatedAt}
end
if rating.value == 'up' then up = up + 1
elseif rating.value == 'down' then down = down + 1
else return redis.error_reply('Invalid rating value') end
if up + down > 9007199254740991 then return redis.error_reply('Rating counter overflow') end
local encoded = cjson.encode(rating)
if not originalFingerprint and fingerprint ~= '' and not clientOwner then
  redis.call('HSET', KEYS[2], ARGV[1], fingerprint, 'client:' .. fingerprint, ARGV[1])
end
redis.call('HSET', KEYS[1], ARGV[1], encoded,
  'upvotes', string.format('%.0f', up), 'downvotes', string.format('%.0f', down),
  'lastUpdated', rating.updatedAt)
return {encoded, string.format('%.0f', up), string.format('%.0f', down), rating.updatedAt}
`;

/** Shared persistence uses the same optional Redis settings as shares and quotas. */
export function createRatingStore(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
}) {
  // Only local development may acknowledge process-local votes. Production
  // must report missing shared persistence instead of losing accepted writes.
  const useMemory = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  let endpoint: string | null = null;
  const token = config.token?.trim() ?? "";
  if (config.url && token) {
    try {
      const url = new URL(config.url.trim());
      if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
        endpoint = url.toString().replace(/\/+$/, "");
      }
    } catch {
      // Misconfiguration is unavailable, never a new empty memory store.
    }
  }

  async function request(body: unknown, pipeline = false): Promise<unknown> {
    if (!endpoint) throw new RatingStoreUnavailableError();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch(endpoint + (pipeline ? "/pipeline" : ""), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: controller.signal,
        cache: "no-store", redirect: "error",
      });
      if (!response.ok) throw new RatingStoreUnavailableError();
      return await response.json();
    } catch {
      throw new RatingStoreUnavailableError();
    } finally {
      clearTimeout(timeout);
    }
  }

  function result(payload: unknown): unknown {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        "error" in payload || !("result" in payload)) throw new RatingStoreUnavailableError();
    return payload.result;
  }

  async function command(args: Array<string | number>): Promise<unknown> {
    return result(await request(args));
  }

  return {
    async getUserRating(input: UserRatingTarget): Promise<RatingValue | null> {
      if (useMemory) return getMemoryUserRating(input);
      return decodeRating(await command(["HGET", contentKey(input), voteField(input.userId)]), input)?.value ?? null;
    },
    async getRatingSummary(input: RatingTarget): Promise<RatingSummary> {
      if (useMemory) return getMemoryRatingSummary(input);
      return decodeSummary(await command(["HMGET", contentKey(input), "upvotes", "downvotes", "lastUpdated"]), input);
    },
    async getRatingSummaries(inputs: RatingTarget[]): Promise<RatingSummary[]> {
      if (useMemory) return inputs.map(getMemoryRatingSummary);
      const summaries: RatingSummary[] = [];
      // One bounded round trip per batch, instead of a request per catalog item.
      for (let offset = 0; offset < inputs.length; offset += 100) {
        const batch = inputs.slice(offset, offset + 100);
        const payload = await request(batch.map((input) => [
          "HMGET", contentKey(input), "upvotes", "downvotes", "lastUpdated",
        ]), true);
        if (!Array.isArray(payload) || payload.length !== batch.length) throw new RatingStoreUnavailableError();
        payload.forEach((row, index) => summaries.push(decodeSummary(result(row), batch[index])));
      }
      return summaries;
    },
    async submitRating(input: RatingSubmission): Promise<{ rating: ContentRating; summary: RatingSummary }> {
      if (useMemory) return submitMemoryRating(input);
      const now = new Date().toISOString();
      const rating: ContentRating = {
        id: makeRatingKey(input), contentType: input.contentType, contentId: input.contentId,
        userId: input.userId, value: input.value, createdAt: now, updatedAt: now,
      };
      const result = await command([
        "EVAL", MUTATE_RATING_SCRIPT, 2, contentKey(input), clientOwnersKey(input),
        voteField(input.userId), JSON.stringify(rating), "submit", input.clientFingerprint ?? "",
      ]);
      if (result === "already_voted") throw new RatingVoteConflictError();
      if (!Array.isArray(result) || result.length !== 4) throw new RatingStoreUnavailableError();
      const saved = decodeRating(result[0], input);
      if (!saved) throw new RatingStoreUnavailableError();
      return { rating: saved, summary: decodeSummary(result.slice(1), {
        contentType: input.contentType, contentId: input.contentId,
      }) };
    },
    async removeRating(input: UserRatingTarget): Promise<{ rating: null; summary: RatingSummary }> {
      if (useMemory) return removeMemoryRating(input);
      const result = await command([
        "EVAL", MUTATE_RATING_SCRIPT, 2, contentKey(input), clientOwnersKey(input), voteField(input.userId),
        JSON.stringify({ ...input, id: makeRatingKey(input), updatedAt: new Date().toISOString() }), "remove", "",
      ]);
      if (!Array.isArray(result) || result.length !== 4 || result[0] !== null) {
        throw new RatingStoreUnavailableError();
      }
      return { rating: null, summary: decodeSummary(result.slice(1), {
        contentType: input.contentType, contentId: input.contentId,
      }) };
    },
  };
}

export const { getUserRating, getRatingSummary, getRatingSummaries, submitRating, removeRating } = createRatingStore();

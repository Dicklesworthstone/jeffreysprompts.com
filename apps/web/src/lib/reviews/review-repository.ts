import { createHash } from "node:crypto";
import { z } from "zod";
import { RATING_CONTENT_TYPES } from "../ratings/rating-store";
import * as memory from "./review-store";
import type {
  Review, ReviewSummary, ReviewVote, SubmitReviewInput, SubmitReviewResult,
  ReportedReview, ReviewModerationInput, ReviewModerationResult,
} from "./review-store";

export { REVIEW_MAX_LENGTH, RESPONSE_MAX_LENGTH, ReviewVoteConflictError } from "./review-store";
export type {
  Review, ReviewSummary, ReviewSortBy, RatingContentType,
  ReportedReview, ReviewModerationInput, ReviewModerationResult,
} from "./review-store";

type ReviewTarget = Pick<Review, "contentType" | "contentId">;
type ReviewListInput = Parameters<typeof memory.listReviewsForContent>[0];
export interface UpdateReviewInput {
  reviewId: string;
  userId: string;
  content?: string;
  rating?: "up" | "down";
}

export class ReviewStoreUnavailableError extends Error {
  constructor() {
    super("Reviews are temporarily unavailable. Please try again later.");
    this.name = "ReviewStoreUnavailableError";
  }
}

const timestamp = z.iso.datetime().refine(value => new Date(value).toISOString() === value);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const reviewSchema = z.object({
  id: z.string(), contentType: z.enum(RATING_CONTENT_TYPES),
  contentId: z.string(), userId: z.string(), displayName: z.string().nullable(),
  rating: z.enum(["up", "down"]), content: z.string(), createdAt: timestamp, updatedAt: timestamp,
  helpfulCount: count, notHelpfulCount: count, reported: z.boolean(),
  reportInfo: z.object({
    reporterId: z.string(), reason: z.string().optional(), createdAt: timestamp,
  }).nullable(),
  authorResponse: z.object({
    id: z.string(), reviewId: z.string(), authorId: z.string(), content: z.string(),
    createdAt: timestamp, updatedAt: timestamp,
  }).nullable(),
});
const voteSchema = z.object({
  id: z.string(), reviewId: z.string(), userId: z.string(),
  isHelpful: z.boolean(), createdAt: timestamp,
});

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const REPORTED_REVIEWS_KEY = "jfp:{reviews:v1}:reported";

function reviewKey(id: string): string {
  return "jfp:{reviews:v1}:review:" + hash(id);
}

function contentKeys(target: ReviewTarget): string[] {
  // The shared hash tag covers dynamically discovered page records under
  // Upstash strict Lua key locking, as well as all atomic mutation indexes.
  const prefix = "jfp:{reviews:v1}:content:" + hash(JSON.stringify([target.contentType, target.contentId]));
  return [":all", ":visible", ":helpful", ":visible-helpful", ":recent", ":stats"]
    .map(suffix => prefix + suffix);
}

function decodeReview(value: unknown, expected?: { id?: string } & Partial<ReviewTarget>): Review | null {
  if (value === null) return null;
  try {
    if (typeof value !== "string") throw new Error("Invalid review record");
    const review = reviewSchema.parse(JSON.parse(value));
    if (review.id !== memory.makeReviewId(review.contentType, review.contentId, review.userId) ||
        (expected?.id !== undefined && review.id !== expected.id) ||
        (expected?.contentId !== undefined && review.contentId !== expected.contentId) ||
        (expected?.contentType !== undefined && review.contentType !== expected.contentType) ||
        !Number.isSafeInteger(review.helpfulCount + review.notHelpfulCount) ||
        (review.authorResponse !== null && review.authorResponse.reviewId !== review.id)) {
      throw new Error("Review identity mismatch");
    }
    return review;
  } catch {
    throw new ReviewStoreUnavailableError();
  }
}

function decodeVote(value: unknown, reviewId: string, userId: string): ReviewVote | null {
  if (value === null) return null;
  try {
    if (typeof value !== "string") throw new Error("Invalid vote record");
    const vote = voteSchema.parse(JSON.parse(value));
    if (vote.reviewId !== reviewId || vote.userId !== userId ||
        vote.id !== "vote:" + reviewId + ":" + userId) throw new Error("Vote identity mismatch");
    return vote;
  } catch {
    throw new ReviewStoreUnavailableError();
  }
}

// All mutations serialize in Redis. Review fields, per-visitor votes, visibility,
// ranking indexes and summary counters change together. Validate before writes:
// Redis Lua errors do not roll back commands already executed.
const MUTATE_REVIEW_SCRIPT = `
local function validTime(value)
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
local function validCount(value)
  return type(value) == 'number' and value >= 0 and value <= 9007199254740991 and value == math.floor(value)
end
local function nextTimestamp(value)
  local parts = {string.match(value,
    '^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.(%d%d%d)Z$')}
  for index, part in ipairs(parts) do parts[index] = tonumber(part) end
  local year, month = parts[1], parts[2]
  local days = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
  if year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0) then days[2] = 29 end
  local maximum = {9999, 12, days[month], 23, 59, 59, 999}
  for index = 7, 1, -1 do
    parts[index] = parts[index] + 1
    if parts[index] <= maximum[index] then break end
    if index == 1 then return nil end
    parts[index] = index <= 3 and 1 or 0
  end
  return string.format('%04d-%02d-%02dT%02d:%02d:%02d.%03dZ', unpack(parts))
end
local function validReview(r)
  if type(r) ~= 'table' or type(r.id) ~= 'string' or type(r.userId) ~= 'string' or
      type(r.contentType) ~= 'string' or type(r.contentId) ~= 'string' or
      type(r.content) ~= 'string' or (r.displayName ~= cjson.null and type(r.displayName) ~= 'string') or
      (r.rating ~= 'up' and r.rating ~= 'down') or type(r.reported) ~= 'boolean' or
      not validCount(r.helpfulCount) or not validCount(r.notHelpfulCount) or
      not validCount(r.helpfulCount + r.notHelpfulCount) or
      not validTime(r.createdAt) or not validTime(r.updatedAt) then return false end
  if r.reportInfo ~= cjson.null then
    local report = r.reportInfo
    if type(report) ~= 'table' or type(report.reporterId) ~= 'string' or
        (report.reason ~= nil and type(report.reason) ~= 'string') or not validTime(report.createdAt) then return false end
  end
  if r.authorResponse ~= cjson.null then
    local response = r.authorResponse
    if type(response) ~= 'table' or type(response.id) ~= 'string' or
        response.reviewId ~= r.id or type(response.authorId) ~= 'string' or
        type(response.content) ~= 'string' or not validTime(response.createdAt) or
        not validTime(response.updatedAt) then return false end
  end
  return true
end
for index, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  local expected = (index == 1 or index == 7 or index == 9) and 'hash' or 'zset'
  if kind ~= 'none' and kind ~= expected then return redis.error_reply('Invalid review storage type') end
end
local input = cjson.decode(ARGV[1])
local operation = ARGV[2]
local now = ARGV[3]
local nowMs = tonumber(ARGV[4])
if not validTime(now) or not nowMs then return redis.error_reply('Invalid timestamp') end
local raw = redis.call('HGET', KEYS[1], 'review')
local review = raw and cjson.decode(raw) or nil
if review and (not validReview(review) or review.id ~= input.id or
    review.contentType ~= input.contentType or review.contentId ~= input.contentId or
    redis.call('HLEN', KEYS[1]) ~= 1 + review.helpfulCount + review.notHelpfulCount) then
  return redis.error_reply('Invalid stored review')
end
if not review and redis.call('HLEN', KEYS[1]) ~= 0 then return redis.error_reply('Review missing from vote storage') end
local clientsLength = redis.call('HLEN', KEYS[9])
local voteCount = review and (review.helpfulCount + review.notHelpfulCount) or 0
if clientsLength % 2 ~= 0 or clientsLength > 2 * voteCount then
  return redis.error_reply('Invalid review vote client index')
end
if review and now <= review.updatedAt then
  now = nextTimestamp(review.updatedAt)
  if not now then return redis.error_reply('Review timestamp overflow') end
end
local visibleCount = redis.call('ZCARD', KEYS[3])
local stats = redis.call('HMGET', KEYS[7], 'helpful', 'notHelpful')
if (stats[1] and not string.match(stats[1], '^%d+$')) or
    (stats[2] and not string.match(stats[2], '^%d+$')) then return redis.error_reply('Invalid review summary') end
local up = stats[1] and tonumber(stats[1]) or (visibleCount == 0 and 0 or nil)
local down = stats[2] and tonumber(stats[2]) or (visibleCount == 0 and 0 or nil)
if not validCount(up) or not validCount(down) or (stats[1] and not stats[2]) or (stats[2] and not stats[1]) then
  return redis.error_reply('Invalid review summary')
end
local wasVisible = review and not review.reported
local oldUp = wasVisible and review.helpfulCount or 0
local oldDown = wasVisible and review.notHelpfulCount or 0
local isNew = not review
local deleted = false
local vote = nil
local newClientFingerprint = nil
local restoreOrder = nil
if operation == 'submit' then
  if review then
    if review.userId ~= input.actor then return nil end
    review.rating = input.rating
    review.content = input.content
    if input.displayName ~= cjson.null then review.displayName = input.displayName end
  else
    review = input.review
  end
elseif not review then
  return nil
elseif operation == 'update' then
  if review.userId ~= input.actor then return nil end
  if input.content ~= nil then review.content = input.content end
  if input.rating ~= nil then review.rating = input.rating end
elseif operation == 'delete' then
  if review.userId ~= input.actor then return nil end
  deleted = true
elseif operation == 'moderate' then
  if not review.reported or review.reportInfo == cjson.null or
      review.updatedAt ~= input.expectedUpdatedAt or
      review.reportInfo.createdAt ~= input.expectedReportedAt then return nil end
  if input.action == 'remove' then
    deleted = true
  elseif input.action == 'restore' then
    if review.createdAt ~= input.createdAt or type(input.createdAtMs) ~= 'number' or
        math.abs(input.createdAtMs) > 8640000000000000 or
        input.createdAtMs ~= math.floor(input.createdAtMs) then
      return redis.error_reply('Invalid review creation time')
    end
    restoreOrder = tonumber(redis.call('ZSCORE', KEYS[2], KEYS[1]))
    if not restoreOrder then return redis.error_reply('Missing review ordering') end
    review.reported = false
    review.reportInfo = cjson.null
  else
    return redis.error_reply('Unknown moderation action')
  end
elseif operation == 'vote' then
  if review.reported or review.userId == input.actor then return nil end
  local previous = redis.call('HGET', KEYS[1], input.voteField)
  local originalFingerprint = redis.call('HGET', KEYS[9], input.voteField)
  if originalFingerprint and (not previous or originalFingerprint == '' or
      redis.call('HGET', KEYS[9], 'client:' .. originalFingerprint) ~= input.voteField) then
    return redis.error_reply('Invalid review vote client owner')
  end
  local fingerprint = input.clientFingerprint or ''
  local clientOwner = fingerprint ~= '' and redis.call('HGET', KEYS[9], 'client:' .. fingerprint) or false
  if clientOwner and (#clientOwner ~= 69 or not string.match(clientOwner, '^vote:%x+$') or
      redis.call('HGET', KEYS[9], clientOwner) ~= fingerprint or
      not redis.call('HGET', KEYS[1], clientOwner)) then
    return redis.error_reply('Invalid review vote client owner')
  end
  if not previous and clientOwner then return 'already_voted' end
  if not originalFingerprint and fingerprint ~= '' and not clientOwner then
    newClientFingerprint = fingerprint
  end
  vote = input.vote
  if previous then
    local old = cjson.decode(previous)
    if old.reviewId ~= review.id or old.userId ~= input.actor or old.id ~= vote.id or
        type(old.isHelpful) ~= 'boolean' or not validTime(old.createdAt) then
      return redis.error_reply('Invalid stored review vote')
    end
    vote.createdAt = old.createdAt
    if old.isHelpful then review.helpfulCount = review.helpfulCount - 1
    else review.notHelpfulCount = review.notHelpfulCount - 1 end
  end
  if vote.isHelpful then review.helpfulCount = review.helpfulCount + 1
  else review.notHelpfulCount = review.notHelpfulCount + 1 end
elseif operation == 'report' then
  if review.reported or review.userId == input.actor then return nil end
  review.reported = true
  review.reportInfo = {reporterId = input.actor, reason = input.reason, createdAt = now}
elseif operation == 'respond' then
  local existing = review.authorResponse
  if existing ~= cjson.null and existing.authorId ~= input.actor then return nil end
  review.authorResponse = {
    id = 'response:' .. review.id, reviewId = review.id, authorId = input.actor,
    content = input.content, createdAt = existing ~= cjson.null and existing.createdAt or now, updatedAt = now
  }
elseif operation == 'deleteResponse' then
  if review.authorResponse == cjson.null or review.authorResponse.authorId ~= input.actor then return nil end
  review.authorResponse = cjson.null
else
  return redis.error_reply('Unknown review operation')
end
review.updatedAt = now
if not validReview(review) then return redis.error_reply('Invalid review mutation') end
local visible = not deleted and not review.reported
up = up - oldUp + (visible and review.helpfulCount or 0)
down = down - oldDown + (visible and review.notHelpfulCount or 0)
if not validCount(up) or not validCount(down) or not validCount(up + down) then
  return redis.error_reply('Invalid review counters')
end
local rankedMember = review.createdAt .. '|' .. KEYS[1]
local encoded = cjson.encode(review)
local encodedVote = vote and cjson.encode(vote) or false
if deleted then
  redis.call('DEL', KEYS[1], KEYS[9])
  redis.call('ZREM', KEYS[2], KEYS[1])
  redis.call('ZREM', KEYS[4], rankedMember)
  redis.call('ZREM', KEYS[8], KEYS[1])
else
  if newClientFingerprint then
    redis.call('HSET', KEYS[9], input.voteField, newClientFingerprint,
      'client:' .. newClientFingerprint, input.voteField)
  end
  redis.call('HSET', KEYS[1], 'review', encoded)
  if vote then redis.call('HSET', KEYS[1], input.voteField, encodedVote) end
  if operation == 'submit' or operation == 'update' then
    redis.call('ZADD', KEYS[2], nowMs, KEYS[1])
    if visible then redis.call('ZADD', KEYS[3], nowMs, KEYS[1]) end
  end
  redis.call('ZADD', KEYS[4], review.helpfulCount, rankedMember)
  if operation == 'report' then redis.call('ZADD', KEYS[8], nowMs, KEYS[1]) end
  if restoreOrder then redis.call('ZREM', KEYS[8], KEYS[1]) end
end
if visible then
  redis.call('ZADD', KEYS[5], review.helpfulCount, rankedMember)
  if isNew then redis.call('ZADD', KEYS[6], nowMs, KEYS[1]) end
  if restoreOrder then
    redis.call('ZADD', KEYS[3], restoreOrder, KEYS[1])
    redis.call('ZADD', KEYS[6], input.createdAtMs, KEYS[1])
  end
else
  redis.call('ZREM', KEYS[3], KEYS[1])
  redis.call('ZREM', KEYS[5], rankedMember)
  redis.call('ZREM', KEYS[6], KEYS[1])
end
redis.call('HSET', KEYS[7], 'helpful', string.format('%.0f', up), 'notHelpful', string.format('%.0f', down))
return {encoded, encodedVote, isNew and 1 or 0}
`;

// A bounded page is read in one snapshot, so deletes/reports cannot leak stale
// hidden records between an index lookup and a separate record fetch.
const LIST_REVIEW_SCRIPT = `
local total = redis.call('ZCARD', KEYS[1])
if tonumber(ARGV[2]) > tonumber(ARGV[3]) then return {total, {}} end
local command = ARGV[1] == 'oldest' and 'ZRANGE' or 'ZREVRANGE'
local members = redis.call(command, KEYS[1], ARGV[2], ARGV[3])
local rows = {}
for _, member in ipairs(members) do
  local key = ARGV[1] == 'most-helpful' and string.match(member, '|(.+)$') or member
  if not key then return redis.error_reply('Invalid review index') end
  local row = redis.call('HGET', key, 'review')
  if not row then return redis.error_reply('Missing indexed review') end
  table.insert(rows, row)
end
return {total, rows}
`;

const SUMMARY_SCRIPT = `
local total = redis.call('ZCARD', KEYS[1])
local recent = redis.call('ZCOUNT', KEYS[2], ARGV[1], '+inf')
local stats = redis.call('HMGET', KEYS[3], 'helpful', 'notHelpful')
if total > 0 and (not stats[1] or not stats[2]) then return redis.error_reply('Missing review summary') end
return {total, recent, stats[1] or '0', stats[2] or '0'}
`;

/** Only non-production callers without Redis configuration may use the local backend. */
export function createReviewRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
}) {
  // A production worker's memory cannot preserve accepted reviews across
  // requests or cold starts. Missing persistence follows the same error path
  // as an unavailable configured backend.
  const useMemory = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  const token = config.token?.trim() ?? "";
  let endpoint: string | null = null;
  if (config.url && token) {
    try {
      const url = new URL(config.url.trim());
      if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
        endpoint = url.toString().replace(/\/+$/, "");
      }
    } catch {
      // Keep the configured backend unavailable instead of accepting transient data.
    }
  }

  async function command(args: Array<string | number>): Promise<unknown> {
    if (!endpoint) throw new ReviewStoreUnavailableError();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(args), signal: controller.signal,
        cache: "no-store", redirect: "error",
      });
      if (!response.ok) throw new ReviewStoreUnavailableError();
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
          "error" in payload || !("result" in payload)) throw new ReviewStoreUnavailableError();
      return payload.result;
    } catch {
      throw new ReviewStoreUnavailableError();
    } finally {
      clearTimeout(timeout);
    }
  }

  async function getReviewById(id: string): Promise<Review | null> {
    if (useMemory) return memory.getReviewById(id);
    return decodeReview(await command(["HGET", reviewKey(id), "review"]), { id });
  }

  async function getReviewSummary(target: ReviewTarget): Promise<ReviewSummary> {
    if (useMemory) return memory.getReviewSummary(target);
    const keys = contentKeys(target);
    const values = await command([
      "EVAL", SUMMARY_SCRIPT, 3, keys[1], keys[4], keys[5],
      Date.now() - 30 * 24 * 60 * 60 * 1000,
    ]);
    if (!Array.isArray(values) || values.length !== 4) throw new ReviewStoreUnavailableError();
    const [total, recent, up, down] = values.map(value => {
      if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) {
        throw new ReviewStoreUnavailableError();
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new ReviewStoreUnavailableError();
      return parsed;
    });
    if (recent > total || !Number.isSafeInteger(up + down) || (total === 0 && up + down !== 0)) {
      throw new ReviewStoreUnavailableError();
    }
    return { contentType: target.contentType, contentId: target.contentId, totalReviews: total, recentReviews: recent,
      averageHelpfulness: up + down === 0 ? 0 : Math.round(up / (up + down) * 100) };
  }

  async function mutate(
    operation: string, target: ReviewTarget & { id: string }, fields: Record<string, unknown>
  ): Promise<{ review: Review; vote: ReviewVote | null; isNew: boolean } | null> {
    const now = new Date();
    const result = await command([
      "EVAL", MUTATE_REVIEW_SCRIPT, 9, reviewKey(target.id), ...contentKeys(target), REPORTED_REVIEWS_KEY,
      reviewKey(target.id) + ":vote-clients",
      JSON.stringify({
        id: target.id, contentType: target.contentType, contentId: target.contentId, ...fields,
      }), operation, now.toISOString(), now.getTime(),
    ]);
    if (result === "already_voted" && operation === "vote") throw new memory.ReviewVoteConflictError();
    if (result === null) return null;
    if (!Array.isArray(result) || result.length !== 3 || (result[2] !== 0 && result[2] !== 1)) {
      throw new ReviewStoreUnavailableError();
    }
    const saved = decodeReview(result[0], target);
    if (!saved) throw new ReviewStoreUnavailableError();
    const vote = result[1] === null || result[1] === false
      ? null : decodeVote(result[1], target.id, String(fields.actor));
    return { review: saved, vote, isNew: result[2] === 1 };
  }

  return {
    getReviewById,
    getReviewSummary,
    async listReportedReviews(input: { limit?: number; offset?: number } = {}): Promise<{
      reviews: ReportedReview[]; total: number; hasMore: boolean;
    }> {
      const limit = Math.max(0, Math.min(100, Math.trunc(input.limit ?? 20)));
      const offset = Math.max(0, Math.trunc(input.offset ?? 0));
      if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(offset + limit)) throw new ReviewStoreUnavailableError();
      if (useMemory) return memory.listReportedReviews({ limit, offset });
      const result = await command([
        "EVAL", LIST_REVIEW_SCRIPT, 1, REPORTED_REVIEWS_KEY, "oldest", offset, offset + limit - 1,
      ]);
      if (!Array.isArray(result) || result.length !== 2 || !Number.isSafeInteger(result[0]) ||
          result[0] < 0 || !Array.isArray(result[1]) || result[1].length > limit) {
        throw new ReviewStoreUnavailableError();
      }
      const reviews = result[1].map(value => {
        const review = decodeReview(value);
        if (!review?.reported || !review.reportInfo) throw new ReviewStoreUnavailableError();
        return { ...review, reportInfo: review.reportInfo };
      });
      return { reviews, total: result[0], hasMore: offset + limit < result[0] };
    },
    async moderateReview(input: ReviewModerationInput): Promise<ReviewModerationResult> {
      if (useMemory) return memory.moderateReview(input);
      const previous = await getReviewById(input.reviewId);
      if (!previous) return "not_found";
      const result = await mutate("moderate", previous, {
        action: input.action, expectedUpdatedAt: input.expectedUpdatedAt,
        expectedReportedAt: input.expectedReportedAt,
        createdAt: previous.createdAt, createdAtMs: Date.parse(previous.createdAt),
      });
      return result ? (input.action === "restore" ? "restored" : "removed") : "conflict";
    },
    async getUserReview(input: Parameters<typeof memory.getUserReview>[0]): Promise<Review | null> {
      if (useMemory) return memory.getUserReview(input);
      return getReviewById(memory.makeReviewId(input.contentType, input.contentId, input.userId));
    },
    async listReviewsForContent(input: ReviewListInput): Promise<ReturnType<typeof memory.listReviewsForContent>> {
      if (useMemory) return memory.listReviewsForContent(input);
      const limit = Math.max(0, Math.min(100, Math.trunc(input.limit ?? 10)));
      const offset = Math.max(0, Math.trunc(input.offset ?? 0));
      if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) throw new ReviewStoreUnavailableError();
      const sort = input.sortBy ?? "newest";
      const keys = contentKeys(input);
      const key = sort === "most-helpful" ? keys[input.includeReported ? 2 : 3] : keys[input.includeReported ? 0 : 1];
      const result = await command(["EVAL", LIST_REVIEW_SCRIPT, 1, key, sort, offset, offset + limit - 1]);
      if (!Array.isArray(result) || result.length !== 2 || !Number.isSafeInteger(result[0]) ||
          result[0] < 0 || !Array.isArray(result[1])) throw new ReviewStoreUnavailableError();
      const reviews = result[1].map(value => {
        const review = decodeReview(value, input);
        if (!review || (!input.includeReported && review.reported)) throw new ReviewStoreUnavailableError();
        return review;
      });
      return { reviews, total: result[0], hasMore: offset + limit < result[0] };
    },
    async submitReview(input: SubmitReviewInput): Promise<SubmitReviewResult> {
      if (useMemory) return memory.submitReview(input);
      const now = new Date().toISOString();
      const review: Review = {
        ...input,
        id: memory.makeReviewId(input.contentType, input.contentId, input.userId),
        content: memory.sanitizeReviewText(input.content.trim()).slice(0, memory.REVIEW_MAX_LENGTH),
        displayName: input.displayName ? memory.sanitizeReviewText(input.displayName.trim()).slice(0, 50) : null,
        createdAt: now, updatedAt: now, helpfulCount: 0, notHelpfulCount: 0,
        reported: false, reportInfo: null, authorResponse: null,
      };
      const result = await mutate("submit", review, {
        actor: input.userId, rating: review.rating, content: review.content,
        displayName: review.displayName, review,
      });
      if (!result) throw new ReviewStoreUnavailableError();
      return { review: result.review, isNew: result.isNew, summary: await getReviewSummary(input) };
    },
    async updateReview(input: UpdateReviewInput): Promise<SubmitReviewResult | null> {
      if (useMemory) {
        // No await between lookup and update: this local operation is atomic too.
        const previous = memory.getReviewById(input.reviewId);
        if (!previous || previous.userId !== input.userId) return null;
        return memory.submitReview({
          ...previous, displayName: previous.displayName ?? undefined,
          content: input.content ?? previous.content, rating: input.rating ?? previous.rating,
        });
      }
      const previous = await getReviewById(input.reviewId);
      if (!previous) return null;
      const result = await mutate("update", previous, {
        actor: input.userId,
        ...(input.content === undefined ? {} : {
          content: memory.sanitizeReviewText(input.content.trim()).slice(0, memory.REVIEW_MAX_LENGTH),
        }),
        ...(input.rating === undefined ? {} : { rating: input.rating }),
      });
      return result ? { review: result.review, isNew: false, summary: await getReviewSummary(previous) } : null;
    },
    async deleteReview(input: Parameters<typeof memory.deleteReview>[0]): Promise<boolean> {
      if (useMemory) return memory.deleteReview(input);
      const previous = await getReviewById(input.reviewId);
      return previous ? Boolean(await mutate("delete", previous, { actor: input.userId })) : false;
    },
    async voteReview(input: Parameters<typeof memory.voteReview>[0]): Promise<ReturnType<typeof memory.voteReview>> {
      if (useMemory) {
        const previous = memory.getReviewById(input.reviewId);
        return previous && !previous.reported && previous.userId !== input.visitorId ? memory.voteReview(input) : null;
      }
      const previous = await getReviewById(input.reviewId);
      if (!previous) return null;
      const vote: ReviewVote = {
        id: "vote:" + input.reviewId + ":" + input.visitorId,
        reviewId: input.reviewId, userId: input.visitorId,
        isHelpful: input.isHelpful, createdAt: new Date().toISOString(),
      };
      const result = await mutate("vote", previous, {
        actor: input.visitorId, vote, voteField: "vote:" + hash(input.visitorId),
        clientFingerprint: input.clientFingerprint ?? "",
      });
      if (result && !result.vote) throw new ReviewStoreUnavailableError();
      return result ? { review: result.review, vote: result.vote! } : null;
    },
    async getVote(input: Parameters<typeof memory.getVote>[0]): Promise<ReviewVote | null> {
      if (useMemory) return memory.getVote(input);
      return decodeVote(await command([
        "HGET", reviewKey(input.reviewId), "vote:" + hash(input.visitorId),
      ]), input.reviewId, input.visitorId);
    },
    async submitAuthorResponse(input: Parameters<typeof memory.submitAuthorResponse>[0]): Promise<ReturnType<typeof memory.submitAuthorResponse>> {
      if (useMemory) {
        const previous = memory.getReviewById(input.reviewId);
        if (!previous || (previous.authorResponse && previous.authorResponse.authorId !== input.authorId)) return null;
        return memory.submitAuthorResponse(input);
      }
      const previous = await getReviewById(input.reviewId);
      if (!previous) return null;
      const result = await mutate("respond", previous, {
        actor: input.authorId,
        content: memory.sanitizeReviewText(input.content.trim()).slice(0, memory.RESPONSE_MAX_LENGTH),
      });
      if (result && !result.review.authorResponse) throw new ReviewStoreUnavailableError();
      return result ? { review: result.review, response: result.review.authorResponse! } : null;
    },
    async deleteAuthorResponse(input: Parameters<typeof memory.deleteAuthorResponse>[0]): Promise<boolean> {
      if (useMemory) return memory.deleteAuthorResponse(input);
      const previous = await getReviewById(input.reviewId);
      return previous ? Boolean(await mutate("deleteResponse", previous, { actor: input.authorId })) : false;
    },
    async reportReview(input: Parameters<typeof memory.reportReview>[0]): Promise<boolean> {
      if (useMemory) {
        const previous = memory.getReviewById(input.reviewId);
        return Boolean(previous && !previous.reported && previous.userId !== input.reporterId && memory.reportReview(input));
      }
      const previous = await getReviewById(input.reviewId);
      return previous ? Boolean(await mutate("report", previous, { actor: input.reporterId, reason: input.reason })) : false;
    },
  };
}

export const {
  getReviewById, getUserReview, listReviewsForContent, getReviewSummary,
  submitReview, updateReview, deleteReview, voteReview, getVote,
  submitAuthorResponse, deleteAuthorResponse, reportReview,
  listReportedReviews, moderateReview,
} = createReviewRepository();

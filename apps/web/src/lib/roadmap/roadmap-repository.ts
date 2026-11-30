import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as local from "./roadmap-store";
import { seedFeatures, seedComments } from "./roadmap-seeds";
import type { FeatureRequest, FeatureSubmission, FeatureStatus, FeatureComment } from "./roadmap-store";

export class RoadmapUnavailableError extends Error {
  constructor() { super("The roadmap is temporarily unavailable. Please try again later."); }
}

const featureSchema = z.object({
  id: z.string(), title: z.string(), description: z.string(), useCase: z.string().optional(),
  status: z.enum(["under_review", "planned", "in_progress", "shipped", "declined"]),
  statusNote: z.string().optional(), plannedQuarter: z.string().optional(), shippedAt: z.iso.datetime().optional(),
  submittedBy: z.string().optional(), submittedByName: z.string().optional(),
  voteCount: z.number().int().nonnegative(), commentCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
const commentSchema = z.object({
  id: z.string(), featureId: z.string(), userId: z.string(), userName: z.string(),
  content: z.string(), isOfficial: z.boolean(), createdAt: z.iso.datetime(),
});

function decode<T>(raw: unknown, schema: z.ZodType<T>): T {
  try {
    if (typeof raw !== "string") throw new Error();
    return schema.parse(JSON.parse(raw));
  } catch { throw new RoadmapUnavailableError(); }
}

const prefix = "jfp:{roadmap:v1}:";
const featuresKey = prefix + "features";
const seedById = new Map(seedFeatures.map(feature => [feature.id, feature]));
function keys(id: string) {
  return [featuresKey, prefix + "owners:" + id, prefix + "comments:" + id];
}
function decodeFeature(id: string, raw: unknown) {
  if (raw === null) return seedById.get(id) ?? null;
  const value = decode(raw, featureSchema);
  if (value.id !== id) throw new RoadmapUnavailableError();
  return value;
}

const READ_DETAIL = `
return {redis.call('HGET', KEYS[1], ARGV[1]),
  redis.call('HEXISTS', KEYS[2], 'user:' .. ARGV[2]),
  redis.call('LRANGE', KEYS[3], 0, -1)}
`;

// Seed rows are read-only defaults until a mutation materializes a row.
// Each mutation reads the current feature and updates its related records
// in one script. Check key types before writing because Lua errors do not roll back.
const WRITE = `
local id, operation, now = ARGV[1], ARGV[2], ARGV[3]
local data = cjson.decode(ARGV[4])
for index, expected in ipairs({'hash', 'hash', 'list'}) do
  local actual = redis.call('TYPE', KEYS[index]).ok
  if actual ~= 'none' and actual ~= expected then return redis.error_reply('Invalid roadmap storage type') end
end
local raw = redis.call('HGET', KEYS[1], id)
if operation == 'create' then
  if raw or ARGV[5] ~= '' or redis.call('EXISTS', KEYS[2], KEYS[3]) ~= 0 then
    return redis.error_reply('Roadmap identifier collision')
  end
  redis.call('HSET', KEYS[1], id, data.record)
  if data.owner then
    redis.call('HSET', KEYS[2], 'user:' .. data.owner, data.fingerprint or '')
    if data.fingerprint then redis.call('HSET', KEYS[2], 'client:' .. data.fingerprint, data.owner) end
  end
  return data.record
end
if not raw then raw = ARGV[5] end
if raw == '' then return false end
local feature = cjson.decode(raw)
local statuses = {under_review = true, planned = true, in_progress = true, shipped = true, declined = true}
if feature.id ~= id or not statuses[feature.status] then return redis.error_reply('Invalid roadmap record') end
for _, field in ipairs({'title', 'description', 'createdAt', 'updatedAt'}) do
  if type(feature[field]) ~= 'string' then return redis.error_reply('Invalid roadmap field') end
end
for _, field in ipairs({'useCase', 'statusNote', 'plannedQuarter', 'shippedAt', 'submittedBy', 'submittedByName'}) do
  if feature[field] ~= nil and type(feature[field]) ~= 'string' then return redis.error_reply('Invalid roadmap field') end
end
for _, field in ipairs({'voteCount', 'commentCount'}) do
  local count = feature[field]
  if type(count) ~= 'number' or count < 0 or count ~= math.floor(count) then return redis.error_reply('Invalid roadmap count') end
end
feature.updatedAt = now
local voteKey, fingerprint
if operation == 'vote' or operation == 'unvote' then
  voteKey = 'user:' .. data.owner
  fingerprint = redis.call('HGET', KEYS[2], voteKey)
  if operation == 'vote' then
    if fingerprint or (data.fingerprint and redis.call('HEXISTS', KEYS[2], 'client:' .. data.fingerprint) == 1) then return 'Already voted' end
    feature.voteCount = feature.voteCount + 1
  else
    if not fingerprint then return 'No vote to remove' end
    feature.voteCount = math.max(0, feature.voteCount - 1)
  end
elseif operation == 'status' then
  feature.status = data.status
  if data.statusNote then feature.statusNote = data.statusNote end
  if data.plannedQuarter then feature.plannedQuarter = data.plannedQuarter end
  if data.status == 'shipped' then feature.shippedAt = feature.shippedAt or now else feature.shippedAt = nil end
elseif operation == 'comment' then
  feature.commentCount = feature.commentCount + 1
else
  return redis.error_reply('Unknown roadmap operation')
end
local updated = cjson.encode(feature)
if operation == 'vote' then
  redis.call('HSET', KEYS[2], voteKey, data.fingerprint or '')
  if data.fingerprint then redis.call('HSET', KEYS[2], 'client:' .. data.fingerprint, data.owner) end
elseif operation == 'unvote' then
  redis.call('HDEL', KEYS[2], voteKey)
  if fingerprint ~= '' then redis.call('HDEL', KEYS[2], 'client:' .. fingerprint) end
elseif operation == 'comment' then
  redis.call('RPUSH', KEYS[3], data.record)
end
redis.call('HSET', KEYS[1], id, updated)
return updated
`;

type VoteResult = ReturnType<typeof local.voteForFeature>;
type CommentInput = Parameters<typeof local.addComment>[0];
type StatusOptions = Parameters<typeof local.updateFeatureStatus>[2];
interface FeatureDetail { feature: FeatureRequest; comments: FeatureComment[]; hasVoted: boolean }
interface RoadmapRepository {
  all(): Promise<FeatureRequest[]>;
  get(id: string): Promise<FeatureRequest | null>;
  detail(id: string, owner: string | null): Promise<FeatureDetail | null>;
  submit(data: FeatureSubmission): Promise<FeatureRequest>;
  vote(id: string, owner: string, fingerprint: string): Promise<VoteResult>;
  unvote(id: string, owner: string): Promise<VoteResult>;
  status(id: string, status: FeatureStatus, options?: StatusOptions): Promise<FeatureRequest | null>;
  comment(data: CommentInput): Promise<FeatureComment | null>;
}

export function createRoadmapRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): RoadmapRepository {
  if (config.url === undefined && config.token === undefined) {
    if (process.env.NODE_ENV === "production") {
      // A deployment without a database can serve the published board. Never
      // acknowledge changes against an instance-local copy in production.
      const unavailable = async (): Promise<never> => { throw new RoadmapUnavailableError(); };
      return {
        all: async () => structuredClone(seedFeatures),
        get: async id => structuredClone(seedById.get(id) ?? null),
        detail: async id => {
          const feature = seedById.get(id);
          return feature ? structuredClone({ feature, comments: seedComments.filter(row => row.featureId === id), hasVoted: false }) : null;
        },
        submit: unavailable, vote: unavailable, unvote: unavailable, status: unavailable, comment: unavailable,
      };
    }
    return {
      all: async () => local.getFeatures(),
      get: async id => local.getFeature(id),
      detail: async (id, owner) => {
        const feature = local.getFeature(id);
        return feature && { feature, comments: local.getFeatureComments(id), hasVoted: !!owner && local.hasUserVoted(id, owner) };
      },
      submit: async data => local.submitFeature(data),
      vote: async (id, owner, clientFingerprint) => local.voteForFeature(id, owner, { clientFingerprint }),
      unvote: async (id, owner) => local.unvoteFeature(id, owner),
      status: async (id, status, options) => local.updateFeatureStatus(id, status, options),
      comment: async data => local.addComment(data),
    };
  }
  const command = createRedisCommand(config, () => new RoadmapUnavailableError());
  function write(id: string, operation: string, data: object) {
    return command(["EVAL", WRITE, 3, ...keys(id), id, operation, new Date().toISOString(),
      JSON.stringify(data), JSON.stringify(seedById.get(id)) ?? ""]);
  }
  async function changeVote(id: string, operation: "vote" | "unvote", owner: string, fingerprint?: string): Promise<VoteResult> {
    const value = await write(id, operation, { owner, fingerprint });
    if (value === null) return { success: false, error: "Feature not found" };
    if (value === "Already voted" || value === "No vote to remove") return { success: false, error: value };
    return { success: true, voteCount: decodeFeature(id, value)!.voteCount };
  }
  return {
    async all() {
      const rows = await command(["HGETALL", featuresKey]);
      if (!Array.isArray(rows) || rows.length % 2) throw new RoadmapUnavailableError();
      const merged = new Map(seedById);
      for (let i = 0; i < rows.length; i += 2) {
        if (typeof rows[i] !== "string" || typeof rows[i + 1] !== "string") throw new RoadmapUnavailableError();
        merged.set(rows[i], decodeFeature(rows[i], rows[i + 1])!);
      }
      return Array.from(merged.values());
    },
    async get(id) { return decodeFeature(id, await command(["HGET", featuresKey, id])); },
    async detail(id, owner) {
      const result = await command(["EVAL", READ_DETAIL, 3, ...keys(id), id, owner ?? ""]);
      if (!Array.isArray(result) || result.length !== 3 || ![0, 1].includes(result[1]) || !Array.isArray(result[2])) throw new RoadmapUnavailableError();
      const feature = decodeFeature(id, result[0]);
      if (!feature) return null;
      const comments = seedComments.filter(comment => comment.featureId === id);
      for (const raw of result[2]) {
        const comment = decode(raw, commentSchema);
        if (comment.featureId !== id) throw new RoadmapUnavailableError();
        comments.push(comment);
      }
      return { feature, comments, hasVoted: !!owner && result[1] === 1 };
    },
    async submit(data) {
      const feature = local.newFeature(data);
      const value = await write(feature.id, "create", {
        record: JSON.stringify(feature), owner: data.submittedBy, fingerprint: data.clientFingerprint,
      });
      if (value === null) throw new RoadmapUnavailableError();
      return decodeFeature(feature.id, value)!;
    },
    vote: (id, owner, fingerprint) => changeVote(id, "vote", owner, fingerprint),
    unvote: (id, owner) => changeVote(id, "unvote", owner),
    async status(id, status, options) {
      const value = await write(id, "status", { status, ...options });
      return value === null ? null : decodeFeature(id, value);
    },
    async comment(data) {
      const comment = { ...data, id: "comment-" + crypto.randomUUID(), isOfficial: data.isOfficial ?? false, createdAt: new Date().toISOString() };
      const value = await write(data.featureId, "comment", { record: JSON.stringify(comment) });
      if (value === null) return null;
      decodeFeature(data.featureId, value);
      return comment;
    },
  };
}

export const roadmapRepository = createRoadmapRepository();

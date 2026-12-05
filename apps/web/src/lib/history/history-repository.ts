import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as memory from "./history-store";
import { HISTORY_RESOURCE_TYPES, type HistoryResourceType, type ViewHistoryEntry } from "./types";

export class HistoryUnavailableError extends Error {
  constructor() { super("Browsing history is temporarily unavailable."); }
}

const WINDOW_SECONDS = 5 * 60;
const RETENTION_SECONDS = 30 * 24 * 60 * 60;
// Preserve the full visible window independently for each resource filter.
export const HISTORY_PAGE_LIMIT = 100;

function bucket(userId: string, type: HistoryResourceType): string {
  const owner = createHash("sha256").update(userId).digest("hex");
  return `jfp:{history:v1:${owner}}:${type}`;
}

// Checking for a repeat and moving it to the front must be one operation.
// The Redis clock orders writes from different workers.
const RECORD = `
local time = redis.call('TIME')
local score = tonumber(time[1]) * 1000000 + tonumber(time[2])
local recent = redis.call('ZREVRANGEBYSCORE', KEYS[1], '+inf', score - ARGV[3] * 1000000)
local entry = cjson.decode(ARGV[1])
local previous
for _, raw in ipairs(recent) do
  local existing = cjson.decode(raw)
  if existing.match == ARGV[2] then
    previous = raw
    entry.id = existing.id
    entry.searchQuery = existing.searchQuery
    break
  end
end
entry.match = ARGV[2]
local raw = cjson.encode(entry)
if previous then redis.call('ZREM', KEYS[1], previous) end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', score - ARGV[4] * 1000000)
redis.call('ZADD', KEYS[1], score, raw)
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -tonumber(ARGV[5])-1)
redis.call('EXPIRE', KEYS[1], ARGV[4])
return {raw, score}
`;

const LIST = `
local time = redis.call('TIME')
local cutoff = (tonumber(time[1]) - tonumber(ARGV[2])) * 1000000 + tonumber(time[2])
local rows = {}
for _, key in ipairs(KEYS) do
  local page = redis.call('ZREVRANGEBYSCORE', key, '+inf', cutoff, 'WITHSCORES', 'LIMIT', 0, ARGV[1])
  for i = 1, #page, 2 do table.insert(rows, {page[i], tonumber(page[i+1])}) end
end
table.sort(rows, function(a,b)
  if a[2] == b[2] then return a[1] > b[1] end
  return a[2] > b[2]
end)
while #rows > tonumber(ARGV[1]) do table.remove(rows) end
return rows
`;

const storedEntry = z.object({
  id: z.string().min(1),
  resourceType: z.enum(HISTORY_RESOURCE_TYPES),
  resourceId: z.string().nullable(),
  searchQuery: z.string().nullable(),
  source: z.string().nullable(),
});

function decodeRow(row: unknown, userId: string): ViewHistoryEntry {
  try {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string"
      || !Number.isSafeInteger(row[1]) || row[1] <= 0) throw new HistoryUnavailableError();
    const entry = storedEntry.parse(JSON.parse(row[0]));
    return { ...entry, userId, viewedAt: new Date(Math.floor(row[1] / 1000)).toISOString(), duration: null };
  } catch {
    throw new HistoryUnavailableError();
  }
}

type View = Pick<ViewHistoryEntry, "userId" | "resourceType" | "resourceId" | "searchQuery" | "source">;
type Query = { userId: string; resourceType: HistoryResourceType | null; limit: number };

export function createHistoryRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN,
}) {
  if (config.url === undefined && config.token === undefined) {
    return memory;
  }
  const command = createRedisCommand(config, () => new HistoryUnavailableError());
  return {
    async recordView({ userId, resourceType, resourceId, searchQuery, source }: View) {
      const match = resourceType === "search" ? searchQuery?.toLowerCase() : resourceId;
      if (!match) throw new Error("Missing history resource");
      const entry = { id: randomUUID(), resourceType, resourceId: resourceType === "search" ? null : resourceId, searchQuery, source };
      const row = await command(["EVAL", RECORD, 1, bucket(userId, resourceType),
        JSON.stringify(entry), match, WINDOW_SECONDS, RETENTION_SECONDS, HISTORY_PAGE_LIMIT]);
      return decodeRow(row, userId);
    },
    async listHistory({ userId, resourceType, limit }: Query) {
      const keys = (resourceType ? [resourceType] : HISTORY_RESOURCE_TYPES).map(type => bucket(userId, type));
      const rows = await command(["EVAL", LIST, keys.length, ...keys, limit, RETENTION_SECONDS]);
      if (!Array.isArray(rows)) throw new HistoryUnavailableError();
      return rows.map(row => decodeRow(row, userId));
    },
    async clearHistory(userId: string) {
      const count = await command(["DEL", ...HISTORY_RESOURCE_TYPES.map(type => bucket(userId, type))]);
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) throw new HistoryUnavailableError();
    },
  };
}

import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as local from "./featured-store";
import type { FeaturedContent, FeaturedStore } from "./featured-store";

export type CreateFeaturedContentInput = Parameters<typeof local.createFeaturedContent>[0];
export type UpdateFeaturedContentInput = Parameters<typeof local.updateFeaturedContent>[0];
export type FeaturedContentQuery = NonNullable<Parameters<typeof local.listFeaturedContent>[0]>;
export interface FeaturedContentPage {
  items: FeaturedContent[];
  stats: ReturnType<typeof local.getFeaturedStats>;
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export class FeaturedStoreUnavailableError extends Error {
  constructor() {
    super("Featured content is temporarily unavailable. Please try again later.");
    this.name = "FeaturedStoreUnavailableError";
  }
}
export class FeaturedInputError extends Error {
  constructor(message: string) { super(message); this.name = "FeaturedInputError"; }
}
export class FeaturedCatalogCapacityError extends Error {
  constructor() {
    super("The featured catalog is full. Shorten existing descriptions before saving more content.");
    this.name = "FeaturedCatalogCapacityError";
  }
}
export class FeaturedWriteConflictError extends Error {
  constructor() {
    super("Featured content changed while saving. Refresh and try again.");
    this.name = "FeaturedWriteConflictError";
  }
}

const identifier = z.string().trim().min(1).max(200);
const position = z.number().int().nonnegative().max(1_000_000);
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const featureType = z.enum(["staff_pick", "featured", "spotlight"]);
const resourceType = z.enum(["prompt", "bundle", "workflow", "collection", "profile"]);
const optionalText = (limit: number) => z.string().max(limit).nullable().optional();
const createSchema = z.object({
  resourceType, resourceId: identifier, resourceTitle: optionalText(140), featureType,
  category: optionalText(80), position: position.optional(),
  headline: optionalText(280), description: optionalText(2000),
  startAt: timestamp.nullable().optional(), endAt: timestamp.nullable().optional(),
  featuredBy: identifier,
});
const updateSchema = z.object({
  id: identifier, position: position.optional(),
  headline: optionalText(280), description: optionalText(2000),
  endAt: timestamp.nullable().optional(),
});
const recordSchema = createSchema.extend({
  id: identifier, position, startAt: timestamp, createdAt: timestamp, isActive: z.boolean(),
}).refine(item => !item.endAt || Date.parse(item.endAt) >= Date.parse(item.startAt));
const idsSchema = z.array(identifier).max(1000).refine(
  ids => new Set(ids).size === ids.length, "Each featured item may appear only once"
);

function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new FeaturedInputError(`Invalid ${issue?.path.join(".") || "featured content"}: ${issue?.message || "invalid value"}`);
  }
  return result.data;
}
function validateSchedule(startAt: string, endAt?: string | null): void {
  if (endAt && Date.parse(endAt) < Date.parse(startAt)) {
    throw new FeaturedInputError("End date must be on or after the start date.");
  }
}

function queryPage(query: FeaturedContentQuery = {}, store?: FeaturedStore): FeaturedContentPage {
  const page = Number.isSafeInteger(query.page) ? Math.max(1, Math.min(query.page!, 1_000_000)) : 1;
  const limit = Number.isSafeInteger(query.limit) ? Math.max(1, Math.min(query.limit!, 100)) : 50;
  const matching = local.listFeaturedContent({ ...query, page: 1, limit: Number.MAX_SAFE_INTEGER }, store);
  const first = (page - 1) * limit;
  return structuredClone({
    items: matching.slice(first, first + limit),
    stats: local.getFeaturedStats(store),
    pagination: { page, limit, total: matching.length, totalPages: Math.ceil(matching.length / limit) },
  });
}

// Leave room below the shared transport's 8MiB response limit. Measure the
// actual nested JSON representation, since row strings and order are escaped
// again in the REST response. Never acknowledge a catalog we cannot read back.
export const MAX_FEATURED_CATALOG_CHARS = 6 * 1024 * 1024;
function assertCatalogFits(store: FeaturedStore, rows: Map<string, string>): void {
  const fields = ["revision", "00000000-0000-4000-8000-000000000000", "order", JSON.stringify(store.order)];
  for (const [id, encoded] of rows) fields.push("item:" + id, encoded);
  if (JSON.stringify({ result: fields }).length > MAX_FEATURED_CATALOG_CHARS) {
    throw new FeaturedCatalogCapacityError();
  }
}
function encodedRows(store: FeaturedStore): Map<string, string> {
  return new Map(Array.from(store.items, ([id, item]) => [id, JSON.stringify(recordSchema.parse(item))]));
}

// Curation is a small, low-write catalog. Read its complete validated snapshot,
// then commit only changed rows with a revision lease. One hash keeps ordering,
// scheduling uniqueness, deactivation and reorder atomic across server workers.
const KEY = "jfp:{featured:v1}:catalog";
const MAX_WRITE_ATTEMPTS = 12;
const WRITE = `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind ~= 'none' and kind ~= 'hash' then return redis.error_reply('Invalid featured storage type') end
local revision = redis.call('HGET', KEYS[1], 'revision') or ''
if revision ~= ARGV[1] then return 0 end
if revision == '' and redis.call('HLEN', KEYS[1]) ~= 0 then
  return redis.error_reply('Missing featured revision')
end
if #ARGV < 3 or (#ARGV - 3) % 2 ~= 0 then return redis.error_reply('Invalid featured mutation') end
local fields = {'revision', ARGV[2], 'order', ARGV[3]}
for index = 4, #ARGV, 2 do
  if string.sub(ARGV[index], 1, 5) ~= 'item:' then return redis.error_reply('Invalid featured field') end
  table.insert(fields, ARGV[index])
  table.insert(fields, ARGV[index + 1])
end
redis.call('HSET', KEYS[1], unpack(fields))
return 1
`;

interface Snapshot {
  store: FeaturedStore;
  revision: string;
  rows: Map<string, string>;
}
function decodeSnapshot(value: unknown): Snapshot {
  try {
    if (!Array.isArray(value) || value.length % 2 !== 0) throw new Error("Invalid featured snapshot");
    if (value.length === 0) return { store: local.createFeaturedStore(), revision: "", rows: new Map() };
    const fields = new Map<string, string>();
    for (let index = 0; index < value.length; index += 2) {
      if (typeof value[index] !== "string" || typeof value[index + 1] !== "string" || fields.has(value[index])) {
        throw new Error("Invalid featured field");
      }
      fields.set(value[index], value[index + 1]);
    }
    const revision = z.uuid().parse(fields.get("revision"));
    const order = z.array(identifier).parse(JSON.parse(fields.get("order") ?? "null"));
    if (new Set(order).size !== order.length || fields.size !== order.length + 2) {
      throw new Error("Invalid featured order");
    }
    const rows = new Map<string, string>();
    const items = order.map(id => {
      const raw = fields.get("item:" + id);
      if (raw === undefined) throw new Error("Missing featured item");
      const item = recordSchema.parse(JSON.parse(raw));
      if (item.id !== id) throw new Error("Featured identity mismatch");
      rows.set(id, raw);
      return item;
    });
    return { store: local.createFeaturedStore(items), revision, rows };
  } catch {
    throw new FeaturedStoreUnavailableError();
  }
}

interface FeaturedRepository {
  query(query?: FeaturedContentQuery): Promise<FeaturedContentPage>;
  get(id: string): Promise<FeaturedContent | null>;
  create(input: CreateFeaturedContentInput): Promise<FeaturedContent>;
  update(input: UpdateFeaturedContentInput): Promise<FeaturedContent | null>;
  remove(id: string): Promise<FeaturedContent | null>;
  reorder(ids: string[]): Promise<void>;
  move(id: string, direction: "up" | "down"): Promise<FeaturedContent | null>;
}

export function createFeaturedRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): FeaturedRepository {
  const useLocal = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  const command = createRedisCommand(config, () => new FeaturedStoreUnavailableError());
  const read = async () => decodeSnapshot(await command(["HGETALL", KEY]));

  async function mutate<T>(operation: (store?: FeaturedStore) => T): Promise<T> {
    if (useLocal) return structuredClone(local.transactFeaturedStore(store => {
      const result = operation(store);
      assertCatalogFits(store, encodedRows(store));
      return result;
    }));
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const snapshot = await read();
      const previousOrder = [...snapshot.store.order];
      const result = operation(snapshot.store);
      const changes: string[] = [];
      const rows = encodedRows(snapshot.store);
      for (const [id, encoded] of rows) {
        if (encoded !== snapshot.rows.get(id)) changes.push("item:" + id, encoded);
      }
      const order = JSON.stringify(snapshot.store.order);
      if (changes.length === 0 && order === JSON.stringify(previousOrder)) return result;
      assertCatalogFits(snapshot.store, rows);
      const saved = await command(["EVAL", WRITE, 1, KEY, snapshot.revision, crypto.randomUUID(), order, ...changes]);
      if (saved === 1) return result;
      // Only an explicit failed lease is safe to retry. Timeouts or malformed
      // responses may follow a successful write and must never be replayed.
      if (saved !== 0) throw new FeaturedStoreUnavailableError();
      if (attempt + 1 < MAX_WRITE_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 20)));
      }
    }
    throw new FeaturedWriteConflictError();
  }

  return {
    async query(query) { return queryPage(query, useLocal ? undefined : (await read()).store); },
    async get(id) {
      const key = validated(identifier, id);
      return structuredClone(local.getFeaturedContent(key, useLocal ? undefined : (await read()).store));
    },
    async create(input) {
      const data = validated(createSchema, input);
      // Fix the start time across retries so contention cannot shift a schedule.
      data.startAt ??= new Date().toISOString();
      validateSchedule(data.startAt, data.endAt);
      return mutate(store => local.createFeaturedContent(data, store));
    },
    async update(input) {
      const data = validated(updateSchema, input);
      return mutate(store => {
        const item = local.getFeaturedContent(data.id, store);
        if (!item) return null;
        validateSchedule(item.startAt, data.endAt === undefined ? item.endAt : data.endAt);
        return local.updateFeaturedContent(data, store);
      });
    },
    async remove(id) {
      const key = validated(identifier, id);
      return mutate(store => local.removeFeaturedContent(key, store));
    },
    async reorder(ids) {
      const orderedIds = validated(idsSchema, ids);
      return mutate(store => local.reorderFeaturedContent(orderedIds, store));
    },
    async move(id, direction) {
      const key = validated(identifier, id);
      const step = validated(z.enum(["up", "down"]), direction);
      return mutate(store => local.moveFeaturedContent(key, step, store));
    },
  };
}

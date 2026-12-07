import { createHash } from "node:crypto";
import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import {
  createDmcaStore, createDmcaRequest, getActiveStrikeCount,
  submitCounterNotice, updateDmcaRequestStatus,
  type CopyrightStrike, type DmcaRequest, type DmcaStatus, type DmcaStore,
} from "./dmca";

export class DmcaStoreUnavailableError extends Error {
  constructor() {
    super("DMCA requests are temporarily unavailable. Please try again later.");
    this.name = "DmcaStoreUnavailableError";
  }
}
export class DmcaInputError extends Error {
  constructor(message: string) { super(message); this.name = "DmcaInputError"; }
}
export class DmcaConflictError extends Error {
  constructor(message = "This request changed. Refresh the queue before reviewing it again.") {
    super(message); this.name = "DmcaConflictError";
  }
}
export class DmcaCapacityError extends Error {
  constructor() {
    super("The DMCA queue has reached its storage limit. Please contact support.");
    this.name = "DmcaCapacityError";
  }
}

const KEY = "jfp:{dmca:v1}:requests";
const INDEX = "index";
const MAX_REQUESTS = 10000;
const MAX_INDEX_RESPONSE_BYTES = 6 * 1024 * 1024;
const MAX_RECORD_RESPONSE_BYTES = 128 * 1024;
const statusSchema = z.enum(["pending", "removed", "counter_pending", "restored", "dismissed"]);
export const dmcaTimestampSchema = z.iso.datetime().refine(value =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const timestamp = dmcaTimestampSchema;
const text = (maximum: number) => z.string().trim().min(1).max(maximum);
const identifier = text(200);
const email = text(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
const httpUrl = text(500).refine(value => {
  try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; }
}, "Invalid URL.");
const contentTypeSchema = z.enum(["prompt", "bundle", "workflow", "collection", "skill", "other"]);
const createSchema = z.object({
  claimantName: text(140), claimantEmail: email, claimantAddress: text(300),
  copyrightedWorkDescription: text(2000), copyrightedWorkUrl: httpUrl.nullable().optional(),
  infringingContentUrl: httpUrl, signature: text(140), signatureDate: timestamp,
  contentType: contentTypeSchema.nullable().optional(),
  contentId: identifier.nullable().optional(), contentOwnerId: identifier.nullable().optional(),
}).strict();
const counterSchema = z.object({
  requestId: identifier, name: text(140), email, address: text(300),
  statement: text(2000), signature: text(140), signatureDate: timestamp.nullable().optional(),
}).strict();
const reviewSchema = z.object({
  requestId: identifier, expectedUpdatedAt: timestamp, status: statusSchema,
  resolvedBy: identifier.nullable().optional(), reviewNotes: z.string().trim().max(2000).nullable().optional(),
}).strict();
const querySchema = z.object({
  status: statusSchema.or(z.literal("all")).default("all"),
  search: z.string().trim().max(2000).default(""),
  page: z.number().int().min(1).max(1000000).default(1),
  limit: z.number().int().min(1).max(50).default(20),
}).strict();

const requestSchema = z.object({
  id: z.uuid(), claimantName: text(140), claimantEmail: email, claimantAddress: text(300),
  copyrightedWorkDescription: text(2000), copyrightedWorkUrl: httpUrl.nullable(),
  infringingContentUrl: httpUrl, signature: text(140), signatureDate: timestamp,
  contentType: contentTypeSchema.nullable(), contentId: identifier.nullable(), contentOwnerId: identifier.nullable(),
  status: statusSchema, createdAt: timestamp, updatedAt: timestamp,
  counterNoticeAt: timestamp.nullable(), counterNoticeContent: text(2000).nullable(),
  counterSignature: text(140).nullable(), counterSignatureDate: timestamp.nullable(),
  counterName: text(140).nullable(), counterEmail: email.nullable(), counterAddress: text(300).nullable(),
  resolvedAt: timestamp.nullable(), resolvedBy: identifier.nullable(),
  resolution: z.enum(["removed", "restored", "dismissed"]).nullable(),
  reviewNotes: z.string().max(2000).nullable(), strikeId: z.uuid().nullable(),
}).strict().refine(record => {
  const created = Date.parse(record.createdAt);
  const updated = Date.parse(record.updatedAt);
  if (updated < created) return false;
  const counter = [record.counterNoticeContent, record.counterSignature, record.counterSignatureDate,
    record.counterName, record.counterEmail, record.counterAddress];
  if (counter.some(value => (value === null) !== (record.counterNoticeAt === null))) return false;
  if (record.counterNoticeAt && (Date.parse(record.counterNoticeAt) < created || Date.parse(record.counterNoticeAt) > updated)) return false;
  if ((record.resolvedAt === null) !== (record.resolution === null)) return false;
  if (record.resolvedBy && !record.resolvedAt) return false;
  if (record.resolvedAt && (Date.parse(record.resolvedAt) < created || Date.parse(record.resolvedAt) > updated)) return false;
  if (["removed", "restored", "dismissed"].includes(record.status) && record.resolution !== record.status) return false;
  return !record.strikeId || Boolean(record.contentOwnerId);
});
const strikeSchema = z.object({
  id: z.uuid(), userId: identifier, dmcaRequestId: z.uuid(), reason: text(2000),
  issuedAt: timestamp, expiresAt: timestamp.nullable(),
}).strict();
const entrySchema = z.object({
  id: z.uuid(), status: statusSchema, createdAt: timestamp, updatedAt: timestamp,
  search: z.string().max(6000), contentOwnerId: identifier.nullable(), strikeId: z.uuid().nullable(),
}).strict();
const indexSchema = z.object({
  version: z.literal(1), revision: z.uuid(), entries: z.array(entrySchema).max(MAX_REQUESTS),
  strikes: z.array(strikeSchema).max(MAX_REQUESTS),
}).strict();
type Index = z.infer<typeof indexSchema>;
type Entry = z.infer<typeof entrySchema>;
export type CreateDmcaInput = z.input<typeof createSchema>;
export type DmcaCounterInput = z.input<typeof counterSchema>;
export type DmcaReviewInput = z.input<typeof reviewSchema>;
export type DmcaQuery = z.input<typeof querySchema>;
export interface DmcaQueryResult {
  requests: DmcaRequest[];
  stats: Record<DmcaStatus, number>;
  pagination: { page: number; limit: number; total: number; totalPages: number };
}
export interface DmcaRepository {
  create(value: CreateDmcaInput): Promise<DmcaRequest>;
  get(id: string): Promise<DmcaRequest | null>;
  query(value?: DmcaQuery): Promise<DmcaQueryResult>;
  submitCounterNotice(value: DmcaCounterInput): Promise<DmcaRequest | null>;
  review(value: DmcaReviewInput): Promise<DmcaRequest | null>;
  getActiveStrikeCount(userId: string): Promise<number>;
}

function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DmcaInputError(parsed.error.issues[0]?.message ?? "Invalid DMCA request.");
  return parsed.data;
}
function field(id: string): string { return "request:" + id; }
function wireSize(raw: string): number { return Buffer.byteLength(JSON.stringify({ result: raw }), "utf8"); }
function lease(raw: string | null): [string, number] {
  return raw === null ? ["", -1] : [createHash("sha1").update(raw, "utf8").digest("hex"), Buffer.byteLength(raw, "utf8")];
}
function entry(record: DmcaRequest): Entry {
  return {
    id: record.id, status: record.status, createdAt: record.createdAt, updatedAt: record.updatedAt,
    search: [record.claimantName, record.claimantEmail, record.infringingContentUrl,
      record.copyrightedWorkDescription].join(" ").toLowerCase(),
    contentOwnerId: record.contentOwnerId ?? null, strikeId: record.strikeId ?? null,
  };
}
function decodeIndex(raw: unknown, count: unknown): Index {
  try {
    if (raw === null) {
      if (count !== 0) throw new Error("Missing queue index");
      return { version: 1, revision: crypto.randomUUID(), entries: [], strikes: [] };
    }
    if (typeof raw !== "string" || wireSize(raw) > MAX_INDEX_RESPONSE_BYTES) throw new Error("Invalid queue");
    const index = indexSchema.parse(JSON.parse(raw));
    if (count !== index.entries.length + 1) throw new Error("Queue cardinality mismatch");
    const entries = new Map(index.entries.map(value => [value.id, value]));
    const strikes = new Map(index.strikes.map(value => [value.id, value]));
    if (entries.size !== index.entries.length || strikes.size !== index.strikes.length) throw new Error("Duplicate queue metadata");
    for (const metadata of index.entries) {
      if (Date.parse(metadata.updatedAt) < Date.parse(metadata.createdAt)) throw new Error("Invalid queue dates");
      if (metadata.strikeId) {
        const strike = strikes.get(metadata.strikeId);
        if (!strike || strike.userId !== metadata.contentOwnerId || strike.dmcaRequestId !== metadata.id) throw new Error("Strike owner mismatch");
      }
    }
    for (const strike of index.strikes) {
      if (entries.get(strike.dmcaRequestId)?.strikeId !== strike.id) throw new Error("Unlinked strike");
    }
    return index;
  } catch { throw new DmcaStoreUnavailableError(); }
}
function decodeRequest(raw: unknown, id: string, index: Index): DmcaRequest | null {
  try {
    const metadata = index.entries.find(value => value.id === id);
    if (raw === null) {
      if (metadata) throw new Error("Missing request");
      return null;
    }
    if (typeof raw !== "string" || wireSize(raw) > MAX_RECORD_RESPONSE_BYTES) throw new Error("Invalid request");
    const record = requestSchema.parse(JSON.parse(raw));
    if (record.id !== id || !metadata || JSON.stringify(entry(record)) !== JSON.stringify(metadata)) throw new Error("Request/index mismatch");
    return record;
  } catch { throw new DmcaStoreUnavailableError(); }
}
function encodeIndex(index: Index): string {
  // Accepted notices retain room for every later status and their first strike.
  // Counter evidence and review notes live in separately bounded records.
  const placeholder = "00000000-0000-4000-8000-000000000000";
  const reserved = {
    ...index,
    entries: index.entries.map(value => ({ ...value, status: "counter_pending",
      strikeId: value.strikeId ?? (value.contentOwnerId ? placeholder : null) })),
    strikes: [...index.strikes, ...index.entries.filter(value => value.contentOwnerId && !value.strikeId).map(value => ({
      id: placeholder, userId: value.contentOwnerId, dmcaRequestId: value.id, reason: "DMCA takedown",
      issuedAt: "2000-01-01T00:00:00.000Z", expiresAt: null,
    }))],
  };
  if (index.entries.length > MAX_REQUESTS || wireSize(JSON.stringify(reserved)) > MAX_INDEX_RESPONSE_BYTES) throw new DmcaCapacityError();
  return JSON.stringify(index);
}
function encodeRequest(record: DmcaRequest): string {
  const parsed = requestSchema.safeParse(record);
  if (!parsed.success) throw new DmcaStoreUnavailableError();
  const raw = JSON.stringify(parsed.data);
  if (wireSize(raw) > MAX_RECORD_RESPONSE_BYTES) throw new DmcaCapacityError();
  return raw;
}
function snapshotStore(record: DmcaRequest | null, strikes: CopyrightStrike[]): DmcaStore {
  const store = createDmcaStore();
  if (record) { store.requests.set(record.id, record); store.order.push(record.id); }
  store.strikes = new Map(strikes.map(value => [value.id, value]));
  store.strikeOrder = strikes.map(value => value.id);
  return store;
}

const READ_INDEX = "return {redis.call('HGET', KEYS[1], 'index') or false, redis.call('HLEN', KEYS[1])}";
const READ_PAIR = "return {redis.call('HGET', KEYS[1], 'index') or false, redis.call('HGET', KEYS[1], ARGV[1]) or false, redis.call('HLEN', KEYS[1])}";
// Compact digest + byte-length leases keep requests below the transport budget:
// the previous searchable index is never resent alongside its replacement.
const CHECK_LEASE = `
local function matches(value, digest, length)
  if not value then return digest == '' and tonumber(length) == -1 end
  return #value == tonumber(length) and redis.sha1hex(value) == digest
end
`;
const WRITE = CHECK_LEASE + `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind ~= 'none' and kind ~= 'hash' then return redis.error_reply('Invalid DMCA storage type') end
if not matches(redis.call('HGET', KEYS[1], 'index'), ARGV[1], ARGV[2]) then return 0 end
if redis.call('HLEN', KEYS[1]) ~= tonumber(ARGV[3]) then return redis.error_reply('Invalid DMCA queue cardinality') end
if not matches(redis.call('HGET', KEYS[1], ARGV[4]), ARGV[5], ARGV[6]) then return redis.error_reply('DMCA record/index mismatch') end
redis.call('HSET', KEYS[1], 'index', ARGV[7], ARGV[4], ARGV[8])
return 1
`;
const READ_PAGE = CHECK_LEASE + `
if not matches(redis.call('HGET', KEYS[1], 'index'), ARGV[1], ARGV[2]) then return {0} end
if redis.call('HLEN', KEYS[1]) ~= tonumber(ARGV[3]) then return redis.error_reply('Invalid DMCA queue cardinality') end
local values = {1}
for i = 4, #ARGV do
  local value = redis.call('HGET', KEYS[1], ARGV[i])
  if not value then return redis.error_reply('DMCA queue record missing') end
  table.insert(values, value)
end
return values
`;
function developmentFields(): Map<string, string> {
  const root = globalThis as typeof globalThis & { __jfp_dmca_repository__?: Map<string, string> };
  return root.__jfp_dmca_repository__ ??= new Map<string, string>();
}
async function pause(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 20))); }

export function createDmcaRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): DmcaRepository {
  const useMemory = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  const command = createRedisCommand(config, () => new DmcaStoreUnavailableError());
  async function readIndex() {
    const fields = useMemory ? developmentFields() : null;
    const result = fields ? [fields.get(INDEX) ?? null, fields.size] : await command(["EVAL", READ_INDEX, 1, KEY]);
    if (!Array.isArray(result) || result.length !== 2) throw new DmcaStoreUnavailableError();
    return { raw: result[0] as string | null, count: result[1] as number, index: decodeIndex(result[0], result[1]) };
  }
  async function pair(id: string) {
    const fields = useMemory ? developmentFields() : null;
    const result = fields ? [fields.get(INDEX) ?? null, fields.get(field(id)) ?? null, fields.size]
      : await command(["EVAL", READ_PAIR, 1, KEY, field(id)]);
    if (!Array.isArray(result) || result.length !== 3) throw new DmcaStoreUnavailableError();
    const index = decodeIndex(result[0], result[2]);
    return { indexRaw: result[0] as string | null, recordRaw: result[1] as string | null,
      count: result[2] as number, index, record: decodeRequest(result[1], id, index) };
  }
  async function mutate(id: string, apply: (record: DmcaRequest | null, store: DmcaStore) => DmcaRequest | null): Promise<DmcaRequest | null> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const previous = await pair(id);
      const store = snapshotStore(previous.record, previous.index.strikes);
      const next = apply(previous.record, store);
      if (!next) return null;
      if (next.id !== id) throw new DmcaStoreUnavailableError();
      const index: Index = { ...previous.index, revision: crypto.randomUUID(),
        entries: [entry(next), ...previous.index.entries.filter(value => value.id !== id)],
        strikes: [...store.strikes.values()].map(value => ({ ...value, expiresAt: value.expiresAt ?? null })),
      };
      const indexRaw = encodeIndex(index);
      const recordRaw = encodeRequest(next);
      // Validate owner links and every strike before publishing either object.
      decodeIndex(indexRaw, index.entries.length + 1);
      decodeRequest(recordRaw, id, index);
      let saved: unknown;
      if (useMemory) {
        const fields = developmentFields();
        if ((fields.get(INDEX) ?? null) !== previous.indexRaw) saved = 0;
        else {
          if (fields.size !== previous.count || (fields.get(field(id)) ?? null) !== previous.recordRaw) throw new DmcaStoreUnavailableError();
          fields.set(INDEX, indexRaw);
          fields.set(field(id), recordRaw);
          saved = 1;
        }
      } else {
        saved = await command(["EVAL", WRITE, 1, KEY, ...lease(previous.indexRaw), previous.count,
          field(id), ...lease(previous.recordRaw), indexRaw, recordRaw]);
      }
      if (saved === 1) return structuredClone(next);
      // Only an explicit lost lease is retryable. A lost acknowledgment may
      // already have committed the notice, decision and strike together.
      if (saved !== 0) throw new DmcaStoreUnavailableError();
      if (attempt < 11) await pause();
    }
    throw new DmcaConflictError();
  }
  return {
    async create(value) {
      const record = createDmcaRequest(input(createSchema, value), createDmcaStore());
      const saved = await mutate(record.id, previous => {
        if (previous) throw new DmcaConflictError("This request has already been recorded.");
        return record;
      });
      if (!saved) throw new DmcaStoreUnavailableError();
      return saved;
    },
    async get(id) { return structuredClone((await pair(input(identifier, id))).record); },
    async submitCounterNotice(value) {
      const data = input(counterSchema, value);
      return mutate(data.requestId, (previous, store) => {
        if (!previous) return null;
        const updated = submitCounterNotice(data, store);
        if (!updated) throw new DmcaConflictError("A counter-notice has already been recorded or this request is closed.");
        return updated;
      });
    },
    async review(value) {
      const data = input(reviewSchema, value);
      return mutate(data.requestId, (previous, store) => {
        if (!previous) return null;
        if (previous.updatedAt !== data.expectedUpdatedAt) throw new DmcaConflictError();
        return updateDmcaRequestStatus(data, store);
      });
    },
    async getActiveStrikeCount(userId) {
      const id = input(identifier, userId);
      return getActiveStrikeCount(id, snapshotStore(null, (await readIndex()).index.strikes));
    },
    async query(value = {}) {
      const query = input(querySchema, value);
      for (let attempt = 0; attempt < 12; attempt++) {
        const snapshot = await readIndex();
        const stats: Record<DmcaStatus, number> = { pending: 0, removed: 0, counter_pending: 0, restored: 0, dismissed: 0 };
        for (const metadata of snapshot.index.entries) stats[metadata.status]++;
        const search = query.search.toLowerCase();
        const matches = snapshot.index.entries.filter(value =>
          (query.status === "all" || value.status === query.status) && (!search || value.search.includes(search)))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
        const start = (query.page - 1) * query.limit;
        const selected = matches.slice(start, start + query.limit);
        let result: unknown;
        if (useMemory) {
          const fields = developmentFields();
          if ((fields.get(INDEX) ?? null) !== snapshot.raw) result = [0];
          else {
            if (fields.size !== snapshot.count) throw new DmcaStoreUnavailableError();
            result = [1, ...selected.map(value => fields.get(field(value.id)) ?? null)];
          }
        } else result = await command(["EVAL", READ_PAGE, 1, KEY, ...lease(snapshot.raw), snapshot.count, ...selected.map(value => field(value.id))]);
        if (Array.isArray(result) && result.length === 1 && result[0] === 0) { if (attempt < 11) await pause(); continue; }
        if (!Array.isArray(result) || result[0] !== 1 || result.length !== selected.length + 1) throw new DmcaStoreUnavailableError();
        const requests = selected.map((value, offset) => {
          const request = decodeRequest(result[offset + 1], value.id, snapshot.index);
          if (!request) throw new DmcaStoreUnavailableError();
          return request;
        });
        return { requests, stats, pagination: { page: query.page, limit: query.limit,
          total: matches.length, totalPages: Math.ceil(matches.length / query.limit) } };
      }
      throw new DmcaConflictError();
    },
  };
}

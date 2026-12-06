import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import { createModerationRepository, moderationUserIdSchema } from "./action-repository";
import {
  APPEAL_SUBMISSION_WINDOW_DAYS, APPEAL_REVIEW_DEADLINE_DAYS,
  type ModerationAppeal,
} from "./appeal-store";

export class AppealStoreUnavailableError extends Error {
  constructor() {
    super("Appeals are temporarily unavailable. Please try again later.");
    this.name = "AppealStoreUnavailableError";
  }
}
export class AppealInputError extends Error {
  constructor(message: string) { super(message); this.name = "AppealInputError"; }
}
export class AppealConflictError extends Error {
  constructor(message: string) { super(message); this.name = "AppealConflictError"; }
}
export class AppealCapacityError extends Error {
  constructor() {
    super("The appeal queue has reached its storage limit. Please contact support.");
    this.name = "AppealCapacityError";
  }
}

const DAY = 24 * 60 * 60 * 1000;
const KEY = "jfp:{moderation:v1}:appeals";
const INDEX = "index";
const MAX_APPEALS = 10000;
const MAX_INDEX_RESPONSE_BYTES = 6 * 1024 * 1024;
const MAX_RECORD_RESPONSE_BYTES = 128 * 1024;
const statusSchema = z.enum(["pending", "under_review", "approved", "denied"]);
const timestamp = z.iso.datetime().refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const reviewerSchema = moderationUserIdSchema.refine(value => value.length <= 193, "Reviewer identifier is too long.");
const responseSchema = z.string().trim().max(2000);
const createSchema = z.object({
  actionId: z.uuid(), userId: moderationUserIdSchema,
  actionCreatedAt: timestamp.optional(),
  userEmail: z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).nullable().optional(),
  userName: z.string().trim().max(120).nullable().optional(),
  explanation: z.string().trim().min(50).max(2000),
}).strict();

export const appealDecisionSchema = z.union([
  z.object({ resumeApproval: z.literal(true) }).strict(),
  z.object({
    status: z.enum(["under_review", "approved", "denied"]),
    adminResponse: responseSchema.nullable().optional(),
    reverseAction: z.boolean().optional(),
  }).strict().refine(value => value.status === "under_review" || Boolean(value.adminResponse), "A response is required for final decisions.")
    .refine(value => !value.reverseAction || value.status === "approved", "Only an approved appeal can reverse an action."),
]);

const appealSchema = z.object({
  id: z.uuid(), accessToken: z.string().regex(/^[a-f0-9]{64}$/), actionId: z.uuid(),
  userId: moderationUserIdSchema,
  userEmail: z.string().max(254).nullable(), userName: z.string().max(120).nullable(),
  explanation: z.string().min(50).max(2000), status: statusSchema,
  submittedAt: timestamp, deadlineAt: timestamp,
  reviewedAt: timestamp.nullable(), reviewedBy: reviewerSchema.nullable(),
  adminResponse: responseSchema.nullable(),
}).strict();
const intentSchema = z.object({
  reviewedBy: reviewerSchema, adminResponse: responseSchema.min(1), requestedAt: timestamp,
}).strict();
const recordSchema = z.object({
  version: z.literal(1), appeal: appealSchema,
  approvalIntent: intentSchema.nullable(), reversalConfirmed: z.boolean(),
}).strict().refine(record => {
  const appeal = record.appeal;
  if (Date.parse(appeal.deadlineAt) - Date.parse(appeal.submittedAt) !== APPEAL_REVIEW_DEADLINE_DAYS * DAY) return false;
  if ((appeal.reviewedAt === null) !== (appeal.reviewedBy === null)) return false;
  if (appeal.reviewedAt && Date.parse(appeal.reviewedAt) < Date.parse(appeal.submittedAt)) return false;
  if (appeal.status === "pending" && (appeal.reviewedAt || appeal.reviewedBy || appeal.adminResponse)) return false;
  if (appeal.status !== "pending" && !appeal.reviewedAt) return false;
  if ((appeal.status === "approved" || appeal.status === "denied") && !appeal.adminResponse) return false;
  if (record.reversalConfirmed && (appeal.status !== "approved" || record.approvalIntent)) return false;
  const intent = record.approvalIntent;
  return !intent || (appeal.status === "under_review" &&
    appeal.reviewedBy === intent.reviewedBy && appeal.adminResponse === intent.adminResponse &&
    appeal.reviewedAt === intent.requestedAt && !record.reversalConfirmed);
});
const entrySchema = appealSchema.pick({ id: true, actionId: true, status: true, submittedAt: true, deadlineAt: true });
const indexSchema = z.object({
  version: z.literal(1), revision: z.uuid(), entries: z.array(entrySchema).max(MAX_APPEALS),
}).strict();
const querySchema = z.object({
  status: z.enum(["pending", "under_review", "approved", "denied", "all", "open"]).default("pending"),
  sort: z.enum(["deadline", "recent"]).default("deadline"),
  page: z.number().int().min(1).max(1000000).default(1),
  limit: z.number().int().min(1).max(50).default(20),
}).strict();

type RecordEnvelope = z.infer<typeof recordSchema>;
type AppealIndex = z.infer<typeof indexSchema>;
type Entry = z.infer<typeof entrySchema>;
export type CreateAppealInput = z.input<typeof createSchema>;
export type AppealDecision = z.infer<typeof appealDecisionSchema>;
export type AppealQuery = z.input<typeof querySchema>;
export interface AppealView extends ModerationAppeal { approvalPending: boolean }
export interface AppealStats {
  total: number; pending: number; underReview: number; approved: number; denied: number; overdueCount: number;
}
export interface AppealQueryResult {
  appeals: AppealView[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  stats: AppealStats;
}
export interface AppealRepository {
  get(id: string): Promise<AppealView | null>;
  byAction(actionId: string): Promise<AppealView | null>;
  canAppeal(actionId: string, createdAt: string): Promise<{ canAppeal: boolean; reason?: string }>;
  create(input: CreateAppealInput): Promise<AppealView>;
  query(input?: AppealQuery): Promise<AppealQueryResult>;
  review(input: { appealId: string; reviewedBy: string; decision: AppealDecision }): Promise<{ appeal: AppealView; actionReversed: boolean } | null>;
}

function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppealInputError(parsed.error.issues[0]?.message ?? "Invalid appeal request.");
  return parsed.data;
}
function wireSize(raw: string): number { return Buffer.byteLength(JSON.stringify({ result: raw }), "utf8"); }
function recordField(id: string): string { return "appeal:" + id; }
function actionField(id: string): string { return "action:" + id; }
function emptyIndex(): AppealIndex { return { version: 1, revision: crypto.randomUUID(), entries: [] }; }
function entry(record: RecordEnvelope): Entry {
  const { id, actionId, status, submittedAt, deadlineAt } = record.appeal;
  return { id, actionId, status, submittedAt, deadlineAt };
}
function sameEntry(left: Entry, right: Entry): boolean {
  return left.id === right.id && left.actionId === right.actionId && left.status === right.status &&
    left.submittedAt === right.submittedAt && left.deadlineAt === right.deadlineAt;
}
function view(record: RecordEnvelope): AppealView {
  return { ...structuredClone(record.appeal), approvalPending: record.approvalIntent !== null };
}
function decodeIndex(raw: unknown): AppealIndex {
  if (raw === null) return emptyIndex();
  try {
    if (typeof raw !== "string" || wireSize(raw) > MAX_INDEX_RESPONSE_BYTES) throw new Error("Invalid queue");
    const index = indexSchema.parse(JSON.parse(raw));
    if (new Set(index.entries.map(value => value.id)).size !== index.entries.length ||
        new Set(index.entries.map(value => value.actionId)).size !== index.entries.length) throw new Error("Duplicate queue entry");
    return index;
  } catch { throw new AppealStoreUnavailableError(); }
}
function decodeRecord(raw: unknown, id: string): RecordEnvelope | null {
  if (raw === null) return null;
  try {
    if (typeof raw !== "string" || wireSize(raw) > MAX_RECORD_RESPONSE_BYTES) throw new Error("Invalid record");
    const record = recordSchema.parse(JSON.parse(raw));
    if (record.appeal.id !== id) throw new Error("Appeal identity mismatch");
    return record;
  } catch { throw new AppealStoreUnavailableError(); }
}
function encodeIndex(index: AppealIndex): string {
  // Reserve the longest status spelling so finalizing an accepted appeal never
  // runs out of queue-index space as "pending" becomes "under_review".
  const reserved = JSON.stringify({ ...index, entries: index.entries.map(value => ({ ...value, status: "under_review" })) });
  if (index.entries.length > MAX_APPEALS || wireSize(reserved) > MAX_INDEX_RESPONSE_BYTES) throw new AppealCapacityError();
  return JSON.stringify(index);
}
function encodeRecord(record: RecordEnvelope): string {
  const raw = JSON.stringify(recordSchema.parse(record));
  if (wireSize(raw) > MAX_RECORD_RESPONSE_BYTES) throw new AppealCapacityError();
  return raw;
}
function submissionWindow(createdAt: string): { canAppeal: boolean; reason?: string } {
  const created = Date.parse(createdAt);
  if (!Number.isFinite(created)) return { canAppeal: false, reason: "Invalid action date." };
  if (Date.now() - created > APPEAL_SUBMISSION_WINDOW_DAYS * DAY) {
    return { canAppeal: false, reason: "The " + APPEAL_SUBMISSION_WINDOW_DAYS + "-day appeal window has expired." };
  }
  return { canAppeal: true };
}

// All mutable queue fields share one Redis hash. The HSET commits the record,
// compact index and action uniqueness pointer together after an explicit lease.
const READ_PAIR = "return {redis.call('HGET', KEYS[1], 'index') or false, redis.call('HGET', KEYS[1], ARGV[1]) or false}";
const WRITE = [
  "local kind = redis.call('TYPE', KEYS[1]).ok",
  "if kind ~= 'none' and kind ~= 'hash' then return redis.error_reply('Invalid appeal storage type') end",
  "if (redis.call('HGET', KEYS[1], 'index') or '') ~= ARGV[1] then return 0 end",
  "local previous = redis.call('HGET', KEYS[1], ARGV[3]) or ''",
  "if previous ~= ARGV[2] then return redis.error_reply('Appeal record/index mismatch') end",
  "local owner = redis.call('HGET', KEYS[1], ARGV[5])",
  "if ARGV[2] == '' then",
  "  if owner then return redis.error_reply('Appeal action already indexed') end",
  "elseif owner ~= ARGV[6] then return redis.error_reply('Appeal action index mismatch') end",
  "redis.call('HSET', KEYS[1], 'index', ARGV[7], ARGV[3], ARGV[4], ARGV[5], ARGV[6])",
  "return 1",
].join("\n");
const READ_PAGE = [
  "if (redis.call('HGET', KEYS[1], 'index') or '') ~= ARGV[1] then return {0} end",
  "local values = {1}",
  "for i = 2, #ARGV do",
  "  local value = redis.call('HGET', KEYS[1], ARGV[i])",
  "  if not value then return redis.error_reply('Appeal queue record missing') end",
  "  table.insert(values, value)",
  "end",
  "return values",
].join("\n");

function developmentFields(): Map<string, string> {
  const root = globalThis as typeof globalThis & { __jfp_moderation_appeal_repository__?: Map<string, string> };
  return root.__jfp_moderation_appeal_repository__ ??= new Map<string, string>();
}

export function createAppealRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): AppealRepository {
  const useMemory = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  const command = createRedisCommand(config, () => new AppealStoreUnavailableError());
  const actions = createModerationRepository(config);
  async function read(field: string): Promise<unknown> {
    return useMemory ? developmentFields().get(field) ?? null : command(["HGET", KEY, field]);
  }
  async function pair(id: string): Promise<{ indexRaw: string | null; recordRaw: string | null }> {
    const result = useMemory
      ? [developmentFields().get(INDEX) ?? null, developmentFields().get(recordField(id)) ?? null]
      : await command(["EVAL", READ_PAIR, 1, KEY, recordField(id)]);
    if (!Array.isArray(result) || result.length !== 2 || result.some(value => value !== null && typeof value !== "string")) throw new AppealStoreUnavailableError();
    return { indexRaw: result[0], recordRaw: result[1] };
  }
  async function save(indexRaw: string | null, recordRaw: string | null, nextIndex: string, nextRecord: string, record: RecordEnvelope): Promise<unknown> {
    const id = record.appeal.id;
    if (!useMemory) return command(["EVAL", WRITE, 1, KEY, indexRaw ?? "", recordRaw ?? "", recordField(id), nextRecord,
      actionField(record.appeal.actionId), id, nextIndex]);
    const fields = developmentFields();
    if ((fields.get(INDEX) ?? null) !== indexRaw) return 0;
    if ((fields.get(recordField(id)) ?? null) !== recordRaw) throw new AppealStoreUnavailableError();
    const owner = fields.get(actionField(record.appeal.actionId));
    if (recordRaw === null ? owner !== undefined : owner !== id) throw new AppealStoreUnavailableError();
    fields.set(INDEX, nextIndex);
    fields.set(recordField(id), nextRecord);
    fields.set(actionField(record.appeal.actionId), id);
    return 1;
  }
  async function mutate(id: string, apply: (record: RecordEnvelope | null, index: AppealIndex) => RecordEnvelope | null): Promise<RecordEnvelope | null> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const snapshot = await pair(id);
      const index = decodeIndex(snapshot.indexRaw);
      const previous = decodeRecord(snapshot.recordRaw, id);
      const metadata = index.entries.find(value => value.id === id);
      if (Boolean(previous) !== Boolean(metadata) || (previous && metadata && !sameEntry(entry(previous), metadata))) throw new AppealStoreUnavailableError();
      const next = apply(previous, index);
      if (!next || JSON.stringify(next) === snapshot.recordRaw) return next;
      if (next.appeal.id !== id || (previous && next.appeal.actionId !== previous.appeal.actionId)) throw new AppealStoreUnavailableError();
      index.entries = [entry(next), ...index.entries.filter(value => value.id !== id)];
      index.revision = crypto.randomUUID();
      const stored = await save(snapshot.indexRaw, snapshot.recordRaw, encodeIndex(index), encodeRecord(next), next);
      if (stored === 1) return next;
      if (stored !== 0) throw new AppealStoreUnavailableError();
      if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 20)));
    }
    throw new AppealConflictError("The appeal queue changed while saving. Refresh and try again.");
  }
  async function getRecord(id: string): Promise<RecordEnvelope | null> { return decodeRecord(await read(recordField(id)), id); }
  async function byAction(rawId: string): Promise<AppealView | null> {
    const actionId = input(z.uuid(), rawId);
    const pointer = await read(actionField(actionId));
    if (pointer === null) return null;
    const parsed = z.uuid().safeParse(pointer);
    if (!parsed.success) throw new AppealStoreUnavailableError();
    const record = await getRecord(parsed.data);
    if (!record || record.appeal.actionId !== actionId) throw new AppealStoreUnavailableError();
    return view(record);
  }

  return {
    async get(rawId) {
      const record = await getRecord(input(z.uuid(), rawId));
      return record ? view(record) : null;
    },
    byAction,
    async canAppeal(actionId, createdAt) {
      if (await byAction(actionId)) return { canAppeal: false, reason: "An appeal has already been submitted for this action." };
      return submissionWindow(createdAt);
    },
    async create(rawInput) {
      const value = input(createSchema, rawInput);
      const action = await actions.get(value.actionId);
      if (!action || action.userId !== value.userId) throw new AppealInputError("This moderation action does not belong to this visitor.");
      if (action.reversedAt) throw new AppealConflictError("This moderation action has already been reversed.");
      const window = submissionWindow(action.createdAt);
      if (!window.canAppeal) throw new AppealConflictError(window.reason!);
      const now = new Date();
      const record: RecordEnvelope = {
        version: 1, approvalIntent: null, reversalConfirmed: false,
        appeal: {
          id: crypto.randomUUID(), accessToken: (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, ""),
          actionId: action.id, userId: action.userId, userEmail: value.userEmail ?? null, userName: value.userName ?? null,
          explanation: value.explanation, status: "pending", submittedAt: now.toISOString(),
          deadlineAt: new Date(now.getTime() + APPEAL_REVIEW_DEADLINE_DAYS * DAY).toISOString(),
          reviewedAt: null, reviewedBy: null, adminResponse: null,
        },
      };
      const saved = await mutate(record.appeal.id, (previous, index) => {
        if (previous || index.entries.some(value => value.actionId === action.id)) {
          throw new AppealConflictError("An appeal has already been submitted for this action.");
        }
        return record;
      });
      if (!saved) throw new AppealStoreUnavailableError();
      return view(saved);
    },
    async query(rawQuery = {}) {
      const query = input(querySchema, rawQuery);
      for (let attempt = 0; attempt < 12; attempt++) {
        const raw = await read(INDEX);
        const index = decodeIndex(raw);
        const now = Date.now();
        const stats: AppealStats = { total: index.entries.length, pending: 0, underReview: 0, approved: 0, denied: 0, overdueCount: 0 };
        for (const value of index.entries) {
          if (value.status === "under_review") stats.underReview++;
          else stats[value.status]++;
          if ((value.status === "pending" || value.status === "under_review") && Date.parse(value.deadlineAt) < now) stats.overdueCount++;
        }
        const matching = index.entries.filter(value => query.status === "all" || value.status === query.status ||
          (query.status === "open" && (value.status === "pending" || value.status === "under_review"))).sort((a, b) => {
          if (query.sort === "deadline") {
            const aPending = a.status === "pending" || a.status === "under_review";
            const bPending = b.status === "pending" || b.status === "under_review";
            if (aPending && bPending) return Date.parse(a.deadlineAt) - Date.parse(b.deadlineAt) || a.id.localeCompare(b.id);
            if (aPending !== bPending) return aPending ? -1 : 1;
          }
          return Date.parse(b.submittedAt) - Date.parse(a.submittedAt) || a.id.localeCompare(b.id);
        });
        const selected = matching.slice((query.page - 1) * query.limit, query.page * query.limit);
        let result: unknown;
        if (useMemory) {
          const fields = developmentFields();
          result = (fields.get(INDEX) ?? null) !== raw ? [0] : [1, ...selected.map(value => fields.get(recordField(value.id)) ?? null)];
        } else {
          result = await command(["EVAL", READ_PAGE, 1, KEY, typeof raw === "string" ? raw : "", ...selected.map(value => recordField(value.id))]);
        }
        if (!Array.isArray(result)) throw new AppealStoreUnavailableError();
        if (result.length === 1 && result[0] === 0) continue;
        if (result[0] !== 1 || result.length !== selected.length + 1) throw new AppealStoreUnavailableError();
        const rows = result;
        const appeals = selected.map((value, offset) => {
          const record = decodeRecord(rows[offset + 1], value.id);
          if (!record || !sameEntry(entry(record), value)) throw new AppealStoreUnavailableError();
          return view(record);
        });
        return { appeals, pagination: { page: query.page, limit: query.limit, total: matching.length, totalPages: Math.ceil(matching.length / query.limit) }, stats };
      }
      throw new AppealConflictError("The appeal queue changed while loading. Please try again.");
    },
    async review(rawInput) {
      const id = input(z.uuid(), rawInput.appealId);
      const reviewer = input(reviewerSchema, rawInput.reviewedBy);
      const decision = input(appealDecisionSchema, rawInput.decision);
      const started = await mutate(id, record => {
        if (!record) return null;
        if ("resumeApproval" in decision) {
          if (record.approvalIntent || (record.appeal.status === "approved" && record.reversalConfirmed)) return record;
          throw new AppealConflictError("This appeal has no approval awaiting completion.");
        }
        if (record.approvalIntent) throw new AppealConflictError("An approval is already in progress. Resume the saved approval to finish it.");
        if (record.appeal.status === "approved" || record.appeal.status === "denied") throw new AppealConflictError("This appeal has already been decided.");
        const reviewedAt = new Date(Math.max(Date.now(), Date.parse(record.appeal.submittedAt))).toISOString();
        record.appeal.reviewedAt = reviewedAt;
        record.appeal.reviewedBy = reviewer;
        record.appeal.adminResponse = decision.adminResponse ?? null;
        if (decision.status === "approved" && decision.reverseAction) {
          record.approvalIntent = { reviewedBy: reviewer, adminResponse: decision.adminResponse!, requestedAt: reviewedAt };
          record.appeal.status = "under_review";
        } else {
          record.appeal.status = decision.status;
        }
        return record;
      });
      if (!started) return null;
      const intent = started.approvalIntent;
      if (!intent) return { appeal: view(started), actionReversed: started.reversalConfirmed };

      // The durable intent fixes the decision before awaiting another store.
      // Any worker can resume using its saved actor/response; a denial cannot
      // overtake the reversal or turn a failed approval into a false success.
      const reversed = await actions.reverse({
        actionId: started.appeal.actionId, userId: started.appeal.userId,
        reversedBy: "appeal:" + intent.reviewedBy, reason: "Appeal approved: " + intent.adminResponse,
      });
      if (!reversed?.reversedAt) throw new AppealConflictError("The moderation action no longer matches this appeal. Contact support.");
      const finished = await mutate(id, record => {
        if (!record) throw new AppealStoreUnavailableError();
        if (!record.approvalIntent && record.appeal.status === "approved" && record.reversalConfirmed) return record;
        if (JSON.stringify(record.approvalIntent) !== JSON.stringify(intent)) throw new AppealStoreUnavailableError();
        record.appeal.status = "approved";
        record.appeal.reviewedAt = new Date(Math.max(Date.now(), Date.parse(intent.requestedAt))).toISOString();
        record.approvalIntent = null;
        record.reversalConfirmed = true;
        return record;
      });
      if (!finished) throw new AppealStoreUnavailableError();
      return { appeal: view(finished), actionReversed: true };
    },
  };
}

export const getAppeal = (id: string) => createAppealRepository().get(id);
export const getAppealByActionId = (actionId: string) => createAppealRepository().byAction(actionId);
export const canAppealAction = (actionId: string, createdAt: string) => createAppealRepository().canAppeal(actionId, createdAt);
export const createAppeal = (value: CreateAppealInput) => createAppealRepository().create(value);

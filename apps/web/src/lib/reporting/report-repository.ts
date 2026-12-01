import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as memory from "./report-store";
import type { ContentReport, ContentReportWithPriority, ReportAction, ReportQuery, ReportStatus, ReportStore } from "./report-store";

export const REPORT_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const REPORT_MAX_REVIEW_NOTES_LENGTH = 2000;
const MAX_REPORTS = 10_000;
const MAX_RECORD_BYTES = 32 * 1024;
// Leave headroom below the shared Redis transport's 8 MiB response ceiling.
export const MAX_REPORT_CATALOG_CHARS = 6 * 1024 * 1024;
// Intake must leave enough room to record a decision with short review notes.
const PENDING_DECISION_RESERVE = 1024;
const MAX_WRITE_ATTEMPTS = 12;
const KEY = "jfp:{reports:v1}:catalog";

const identifier = z.string().trim().min(1).max(200);
const actor = z.string().trim().min(1).max(80);
const version = z.uuid();
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const action = z.enum(["dismiss", "warn", "remove", "ban"]);
const nullableText = (maximum: number) => z.string().trim().max(maximum).nullable();

export const createReportSchema = z.object({
  contentType: z.enum(memory.REPORT_CONTENT_TYPES),
  contentId: identifier,
  contentTitle: nullableText(140).optional(),
  reason: z.enum(memory.REPORT_REASONS.map(reason => reason.value)),
  details: nullableText(500).optional(),
});
export const reviewReportSchema = z.object({
  reportId: identifier,
  expectedVersion: version,
  action,
  notes: nullableText(REPORT_MAX_REVIEW_NOTES_LENGTH).optional(),
});
export const reviewReportsSchema = z.object({
  items: z.array(z.object({ reportId: identifier, expectedVersion: version })).min(1).max(100)
    .refine(items => new Set(items.map(item => item.reportId)).size === items.length, "Each report may appear only once."),
  action: z.enum(["dismiss", "warn", "remove"]),
  reason: nullableText(REPORT_MAX_REVIEW_NOTES_LENGTH).optional(),
});
const createSchema = createReportSchema.extend({
  reporter: z.object({
    id: identifier,
    name: nullableText(140).optional(),
    email: nullableText(320).optional(),
    ip: nullableText(128).optional(),
  }),
});
const reviewSchema = reviewReportSchema.extend({ reviewerId: actor });
const bulkSchema = reviewReportsSchema.extend({ reviewerId: actor });
const querySchema = z.object({
  status: z.enum(["pending", "reviewed", "actioned", "dismissed", "all"]).optional(),
  contentType: z.enum([...memory.REPORT_CONTENT_TYPES, "all"]).optional(),
  reason: z.enum([...memory.REPORT_REASONS.map(reason => reason.value), "all"]).optional(),
  priority: z.enum(["critical", "high", "medium", "low", "all"]).optional(),
  sort: z.enum(["priority", "recent"]).optional(),
  page: z.number().int().min(1).max(1_000_000).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
const reportSchema = createReportSchema.extend({
  id: version,
  version,
  status: z.enum(["pending", "reviewed", "actioned", "dismissed"]),
  createdAt: timestamp,
  reviewedAt: timestamp.nullable(),
  reviewedBy: actor.nullable(),
  action: action.nullable(),
  reviewNotes: nullableText(REPORT_MAX_REVIEW_NOTES_LENGTH),
  authorTier: z.enum(["standard", "premium", "trusted"]),
  reporter: z.object({
    id: identifier, name: nullableText(140), email: nullableText(320), ip: nullableText(128),
  }).strict(),
}).strict().refine(report => {
  if (report.status === "pending") return report.action === null && report.reviewedAt === null && report.reviewedBy === null;
  if (report.status === "dismissed") return report.action === "dismiss" && report.reviewedAt !== null && report.reviewedBy !== null;
  if (report.status === "actioned") return report.action !== null && report.action !== "dismiss" && report.reviewedAt !== null && report.reviewedBy !== null;
  return true;
}, "Report decision metadata is inconsistent.");

export class ReportStoreUnavailableError extends Error {
  constructor() {
    super("Reports are temporarily unavailable. Please try again later.");
    this.name = "ReportStoreUnavailableError";
  }
}
export class ReportDuplicateError extends Error {
  constructor(public readonly reportId: string) {
    super("We already received your report for this content. No additional submission is needed.");
    this.name = "ReportDuplicateError";
  }
}
export class ReportConflictError extends Error {
  constructor(public readonly reportId: string) {
    super("This report changed since you loaded it. Refresh the queue before recording another decision.");
    this.name = "ReportConflictError";
  }
}
export class ReportCapacityError extends Error {
  constructor(message = "The report queue has reached its storage limit. Please try again later or contact support.") {
    super(message);
    this.name = "ReportCapacityError";
  }
}

export interface ReportPage {
  reports: ContentReportWithPriority[];
  stats: Record<ReportStatus, number>;
  pagination: { page: number; limit: number; total: number; totalPages: number };
}
export type ReportReviewResult =
  | { reportId: string; success: true; action: ReportAction; version: string }
  | { reportId: string; success: false; error: "report_not_found" | "report_conflict" | "report_already_processed"; message: string };

function queryPage(query: ReportQuery = {}, store?: ReportStore): ReportPage {
  const valid = querySchema.parse(query);
  const page = valid.page ?? 1;
  const limit = valid.limit ?? 20;
  // Compute priority and filters once. Rows, counts and stats use one snapshot.
  const matching = memory.listContentReports({ ...valid, page: 1, limit: Number.MAX_SAFE_INTEGER }, store);
  return structuredClone({
    reports: matching.slice((page - 1) * limit, page * limit),
    stats: memory.getReportStats(store),
    pagination: { page, limit, total: matching.length, totalPages: Math.ceil(matching.length / limit) },
  });
}

// Conservative JSON string size, including optional slash and Unicode escaping
// by the REST server. This also accounts for stored JSON being encoded again.
function wireStringSize(value: string): number {
  let size = 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    size += code < 32 || code > 126 ? 6 : code === 34 || code === 47 || code === 92 ? 2 : 1;
  }
  return size;
}
function encodedRows(store: ReportStore): Map<string, string> {
  if (store.reports.size > MAX_REPORTS) throw new ReportCapacityError();
  const rows = new Map<string, string>();
  let size = 128 + wireStringSize(JSON.stringify(store.order));
  for (const [id, report] of store.reports) {
    const encoded = JSON.stringify(reportSchema.parse(report));
    if (Buffer.byteLength(encoded, "utf8") > MAX_RECORD_BYTES) {
      throw new ReportCapacityError("This report is too large. Shorten the review notes before recording the decision.");
    }
    rows.set(id, encoded);
    size += wireStringSize("report:" + id) + wireStringSize(encoded) + 2;
    if (report.status === "pending" || report.status === "reviewed") size += PENDING_DECISION_RESERVE;
    if (size > MAX_REPORT_CATALOG_CHARS) throw new ReportCapacityError();
  }
  return rows;
}

interface Snapshot { store: ReportStore; revision: string; rows: Map<string, string> }

function decodeSnapshot(value: unknown): Snapshot {
  try {
    if (!Array.isArray(value) || value.length % 2 !== 0) throw new Error("Invalid report snapshot");
    if (value.length === 0) return { store: memory.createReportStore(), revision: "", rows: new Map() };
    const fields = new Map<string, string>();
    for (let index = 0; index < value.length; index += 2) {
      if (typeof value[index] !== "string" || typeof value[index + 1] !== "string" || fields.has(value[index])) {
        throw new Error("Invalid report field");
      }
      fields.set(value[index], value[index + 1]);
    }
    const revision = version.parse(fields.get("revision"));
    const order = z.array(version).max(MAX_REPORTS).parse(JSON.parse(fields.get("order") ?? "null"));
    if (new Set(order).size !== order.length || fields.size !== order.length + 2) throw new Error("Invalid report order");
    const rows = new Map<string, string>();
    const reports = order.map(id => {
      const raw = fields.get("report:" + id);
      if (raw === undefined || Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) throw new Error("Invalid report record");
      const report = reportSchema.parse(JSON.parse(raw));
      if (report.id !== id) throw new Error("Report identity mismatch");
      rows.set(id, raw);
      return report;
    });
    const store = memory.createReportStore(reports);
    encodedRows(store);
    return { store, revision, rows };
  } catch {
    throw new ReportStoreUnavailableError();
  }
}

// One HSET publishes all changed rows and their order after the revision check.
const WRITE_SCRIPT = `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind ~= 'none' and kind ~= 'hash' then return redis.error_reply('Invalid report storage type') end
local revision = redis.call('HGET', KEYS[1], 'revision') or ''
if revision ~= ARGV[1] then return 0 end
if revision == '' and redis.call('HLEN', KEYS[1]) ~= 0 then return redis.error_reply('Missing report revision') end
if #ARGV < 3 or (#ARGV - 3) % 2 ~= 0 then return redis.error_reply('Invalid report mutation') end
local fields = {'revision', ARGV[2], 'order', ARGV[3]}
for index = 4, #ARGV, 2 do
  if string.sub(ARGV[index], 1, 7) ~= 'report:' then return redis.error_reply('Invalid report field') end
  table.insert(fields, ARGV[index])
  table.insert(fields, ARGV[index + 1])
end
redis.call('HSET', KEYS[1], unpack(fields))
return 1
`;

/** All production workers share one atomic report catalog. */
export function createReportRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN,
}) {
  const local = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  const command = createRedisCommand(config, () => new ReportStoreUnavailableError());
  const read = async () => decodeSnapshot(await command(["HGETALL", KEY]));

  async function mutate<T>(operation: (store: ReportStore) => T): Promise<T> {
    if (local) {
      return memory.transactReportStore(store => {
        const result = operation(store);
        encodedRows(store);
        return structuredClone(result);
      });
    }
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const snapshot = await read();
      const previousOrder = JSON.stringify(snapshot.store.order);
      const result = operation(snapshot.store);
      const rows = encodedRows(snapshot.store);
      const changes: string[] = [];
      for (const [id, encoded] of rows) {
        if (encoded !== snapshot.rows.get(id)) changes.push("report:" + id, encoded);
      }
      const order = JSON.stringify(snapshot.store.order);
      if (changes.length === 0 && order === previousOrder) return structuredClone(result);
      const saved = await command(["EVAL", WRITE_SCRIPT, 1, KEY, snapshot.revision, randomUUID(), order, ...changes]);
      if (saved === 1) return structuredClone(result);
      // Only a definite lost revision is retryable; a failed response may follow
      // a successful write, so never repeat an ambiguous mutation automatically.
      if (saved !== 0) throw new ReportStoreUnavailableError();
      if (attempt + 1 < MAX_WRITE_ATTEMPTS) await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 20)));
    }
    throw new ReportStoreUnavailableError();
  }

  return {
    async create(input: z.input<typeof createSchema>): Promise<ContentReport> {
      const valid = createSchema.parse(input);
      return mutate(store => {
        const existing = memory.findRecentReport({
          contentType: valid.contentType, contentId: valid.contentId, reporterId: valid.reporter.id,
          windowMs: REPORT_DUPLICATE_WINDOW_MS,
        }, store);
        if (existing) throw new ReportDuplicateError(existing.id);
        return memory.createContentReport(valid, store);
      });
    },
    async get(reportId: string): Promise<ContentReport | null> {
      const id = identifier.parse(reportId);
      return structuredClone(memory.getContentReport(id, local ? undefined : (await read()).store));
    },
    async query(query: ReportQuery = {}): Promise<ReportPage> {
      return queryPage(query, local ? undefined : (await read()).store);
    },
    async review(input: z.input<typeof reviewSchema>): Promise<ContentReport | null> {
      const valid = reviewSchema.parse(input);
      return mutate(store => {
        const current = memory.getContentReport(valid.reportId, store);
        if (!current) return null;
        if (current.version !== valid.expectedVersion) throw new ReportConflictError(valid.reportId);
        return memory.updateContentReport(valid, store);
      });
    },
    async reviewMany(input: z.input<typeof bulkSchema>): Promise<ReportReviewResult[]> {
      const valid = bulkSchema.parse(input);
      return mutate(store => valid.items.map((item): ReportReviewResult => {
        const current = memory.getContentReport(item.reportId, store);
        if (!current) return { reportId: item.reportId, success: false, error: "report_not_found", message: "Report not found." };
        if (current.version !== item.expectedVersion) return {
          reportId: item.reportId, success: false, error: "report_conflict",
          message: "This report changed since you selected it. Refresh and review its latest decision.",
        };
        if (current.status !== "pending") return {
          reportId: item.reportId, success: false, error: "report_already_processed",
          message: "This report already has a recorded decision.",
        };
        const updated = memory.updateContentReport({
          reportId: item.reportId, action: valid.action, reviewerId: valid.reviewerId, notes: valid.reason,
        }, store)!;
        return { reportId: updated.id, success: true, action: valid.action, version: updated.version };
      }));
    },
  };
}

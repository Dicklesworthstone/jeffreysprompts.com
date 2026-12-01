/** @vitest-environment node */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  createReportRepository, ReportCapacityError, ReportConflictError,
  ReportDuplicateError, ReportStoreUnavailableError, REPORT_DUPLICATE_WINDOW_MS,
} from "./report-repository";
import { createReportStore, type ContentReport } from "./report-store";

const config = { url: "https://reports-redis.test", token: "reports-test-token" };
const catalogKey = "jfp:{reports:v1}:catalog";
const submission = {
  contentType: "prompt" as const, contentId: "idea-wizard", contentTitle: "Idea wizard",
  reason: "spam" as const, details: "Misleading content", reporter: { id: "reporter-one" },
};
const globalStore = globalThis as unknown as Record<string, unknown>;
function clearMemory() { delete globalStore.__jfp_content_report_store__; }
function storedReport(overrides: Partial<ContentReport> = {}): ContentReport {
  return {
    id: crypto.randomUUID(), version: crypto.randomUUID(),
    contentType: "prompt", contentId: crypto.randomUUID(), contentTitle: null,
    reason: "spam", details: null, status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z", reviewedAt: null, reviewedBy: null,
    action: null, reviewNotes: null, authorTier: "standard",
    reporter: { id: "reporter", name: "Anonymous", email: null, ip: null },
    ...overrides,
  };
}

describe("report persistence availability and development transactions", () => {
  beforeEach(() => { clearMemory(); vi.stubEnv("NODE_ENV", "test"); });
  afterEach(() => { clearMemory(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it.each([
    { url: config.url }, { token: config.token }, { url: "", token: "" },
    { url: "http://reports-redis.test", token: config.token },
    { url: "https://name:secret@reports-redis.test", token: config.token },
  ])("rejects unsafe or incomplete persistence configuration without using memory: %j", async settings => {
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    const repository = createReportRepository(settings);
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    await expect(repository.query()).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    expect(transport).not.toHaveBeenCalled();
    expect((await createReportRepository({}).query()).pagination.total).toBe(0);
  });

  it("never confirms a volatile report or empty queue in unconfigured production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const repository = createReportRepository({});
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    await expect(repository.query()).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    await expect(repository.review({
      reportId: "missing", expectedVersion: crypto.randomUUID(), action: "dismiss", reviewerId: "admin",
    })).rejects.toBeInstanceOf(ReportStoreUnavailableError);
  });

  it.each([
    ["revision", crypto.randomUUID(), "order", "[]", "report:orphan", "{}"],
    ["revision", "invalid", "order", "[]"],
    ["order", "[]"],
    ["revision", crypto.randomUUID(), "order", JSON.stringify([crypto.randomUUID()])],
  ])("rejects incomplete snapshots before any write: %j", async (...fields) => {
    const transport = vi.fn().mockResolvedValue(Response.json({ result: fields }));
    vi.stubGlobal("fetch", transport);
    await expect(createReportRepository(config).create(submission)).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("never retries an ambiguous acknowledgment", async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ result: [] }))
      .mockResolvedValueOnce(Response.json({ result: "unknown" }));
    vi.stubGlobal("fetch", transport);
    await expect(createReportRepository(config).create(submission)).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("times out stalled response bodies instead of leaving submission pending forever", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream())));
    const pending = expect(createReportRepository(config).query()).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
  });

  it("keeps submissions, decisions and notes isolated from response mutation", async () => {
    const repository = createReportRepository({});
    const created = await repository.create(submission);
    created.details = "Changed outside the repository";
    created.reporter.id = "someone else";
    const unchanged = await repository.get(created.id);
    expect(unchanged?.details).toBe(submission.details);
    expect(unchanged?.reporter.id).toBe(submission.reporter.id);
    const decision = await repository.review({
      reportId: created.id, expectedVersion: created.version, action: "remove",
      notes: "Confirmed misleading instructions", reviewerId: "moderator",
    });
    expect(decision).toMatchObject({
      status: "actioned", action: "remove", reviewNotes: "Confirmed misleading instructions", reviewedBy: "moderator",
    });
    expect(decision?.version).not.toBe(created.version);
    decision!.reviewNotes = "Changed response";
    expect((await repository.get(created.id))?.reviewNotes).toBe("Confirmed misleading instructions");
  });

  it("rejects stale decisions and leaves the winning reviewer and notes intact", async () => {
    const repository = createReportRepository({});
    const report = await repository.create(submission);
    await repository.review({
      reportId: report.id, expectedVersion: report.version, action: "dismiss", notes: "False positive", reviewerId: "first",
    });
    await expect(repository.review({
      reportId: report.id, expectedVersion: report.version, action: "remove", notes: "Stale", reviewerId: "second",
    })).rejects.toBeInstanceOf(ReportConflictError);
    expect(await repository.get(report.id)).toMatchObject({
      status: "dismissed", action: "dismiss", reviewNotes: "False positive", reviewedBy: "first",
    });
  });

  it("blocks repeat submissions for exactly the duplicate window, including resolved reports", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
    const repository = createReportRepository({});
    const first = await repository.create(submission);
    await repository.review({
      reportId: first.id, expectedVersion: first.version, action: "dismiss", reviewerId: "admin",
    });
    vi.setSystemTime(Date.now() + REPORT_DUPLICATE_WINDOW_MS - 1);
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ReportDuplicateError);
    vi.setSystemTime(Date.now() + 1);
    expect((await repository.create(submission)).id).not.toBe(first.id);
    expect((await repository.query()).pagination.total).toBe(2);
  });

  it("validates entire bulk requests and required versions before touching any report", async () => {
    const repository = createReportRepository({});
    const report = await repository.create(submission);
    const item = { reportId: report.id, expectedVersion: report.version };
    await expect(repository.reviewMany({
      items: [item, item], action: "dismiss", reviewerId: "admin",
    })).rejects.toBeInstanceOf(ZodError);
    await expect(repository.reviewMany({
      items: [item], action: "dismiss", reason: "x".repeat(2001), reviewerId: "admin",
    })).rejects.toBeInstanceOf(ZodError);
    await expect(repository.review({
      reportId: report.id, expectedVersion: "", action: "dismiss", reviewerId: "admin",
    })).rejects.toBeInstanceOf(ZodError);
    expect(await repository.get(report.id)).toEqual(report);
  });

  it("returns all pages and filter totals with priority based on the complete snapshot", async () => {
    const repository = createReportRepository({});
    for (let index = 0; index < 55; index++) {
      await repository.create({ ...submission, reporter: { id: "reporter-" + index } });
    }
    const first = await repository.query({ status: "pending", page: 1, limit: 20 });
    const third = await repository.query({ status: "pending", page: 3, limit: 20 });
    expect(first.pagination).toEqual({ page: 1, limit: 20, total: 55, totalPages: 3 });
    expect(third.reports).toHaveLength(15);
    expect(third.stats).toEqual({ pending: 55, actioned: 0, reviewed: 0, dismissed: 0 });
    expect(third.reports.every(report => report.priority.reportCount === 55)).toBe(true);
    expect(first.reports.some(report => third.reports.some(other => other.id === report.id))).toBe(false);
    const empty = await repository.query({ contentType: "workflow" });
    expect(empty.pagination.total).toBe(0);
    expect(empty.stats.pending).toBe(55);
  });

  it("rolls back an over-capacity bulk decision together with every changed version", async () => {
    const reports = Array.from({ length: 500 }, () => storedReport({
      status: "actioned", action: "remove", reviewedAt: "2026-01-02T00:00:00.000Z",
      reviewedBy: "admin", reviewNotes: "界".repeat(2000),
    }));
    const pending = storedReport();
    const previous = createReportStore([...reports, pending]);
    globalStore.__jfp_content_report_store__ = previous;
    await expect(createReportRepository({}).reviewMany({
      items: [{ reportId: pending.id, expectedVersion: pending.version }],
      action: "dismiss", reason: "Must not be stored", reviewerId: "admin",
    })).rejects.toBeInstanceOf(ReportCapacityError);
    expect(globalStore.__jfp_content_report_store__).toBe(previous);
    expect(previous.reports.get(pending.id)).toEqual(pending);
  });

  it("keeps room for decisions when new intake reaches the catalog boundary", async () => {
    const reports = Array.from({ length: 2400 }, () => storedReport({ details: "界".repeat(500) }));
    const repository = createReportRepository({});
    // Locate the real admission boundary without duplicating its size formula.
    let lower = 0;
    let upper = reports.length;
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2);
      globalStore.__jfp_content_report_store__ = createReportStore(reports.slice(0, middle));
      try { await repository.create(submission); lower = middle; }
      catch (error) {
        if (!(error instanceof ReportCapacityError)) throw error;
        upper = middle - 1;
      }
    }
    expect(lower).toBeGreaterThan(500);
    expect(lower).toBeLessThan(reports.length);
    globalStore.__jfp_content_report_store__ = createReportStore(reports.slice(0, lower));
    const report = await repository.create(submission);
    const previous = globalStore.__jfp_content_report_store__;
    // A full-size incoming report cannot displace existing reports.
    await expect(repository.create({
      ...submission, contentId: "another-content", details: "界".repeat(500),
    })).rejects.toBeInstanceOf(ReportCapacityError);
    expect(globalStore.__jfp_content_report_store__).toBe(previous);
    const reviewed = await repository.review({
      reportId: report.id, expectedVersion: report.version, action: "dismiss",
      notes: "Reviewed and dismissed", reviewerId: "moderator",
    });
    expect(reviewed?.status).toBe("dismissed");
    expect((await repository.query({ status: "all" })).pagination.total).toBe(lower + 1);
  }, 15_000);
});

// Exercise the shipped Lua, actual Redis ordering and concurrent workers. Only
// the HTTPS adapter is replaced; no in-memory emulation of Redis commands.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);
describe.skipIf(!redisServerPath || !redisCliPath)("report queue with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];
  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [
      ...connectionArgs, "-2", "--json", ...args.map(String),
    ], { timeout: 5000, maxBuffer: 10 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  async function restTransport(url: unknown, init?: RequestInit) {
    expect(url).toBe(config.url);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const args = JSON.parse(String(init?.body)) as Array<string | number>;
    try { return Response.json({ result: await redis(args) }); }
    catch { return Response.json({ error: "Redis command failed" }); }
  }
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-reports-redis-test-"));
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("No loopback port allocated");
    const port = String(address.port);
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    connectionArgs = ["-h", "127.0.0.1", "-p", port];
    server = spawn(redisServerPath!, [
      "--bind", "127.0.0.1", "--port", port, "--save", "", "--appendonly", "no", "--dir", directory,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Redis did not become ready: " + output)), 5000);
      server.once("error", error => { clearTimeout(timer); reject(error); });
      server.once("exit", code => { clearTimeout(timer); reject(new Error("Redis exited: " + code + ": " + output)); });
      server.stderr?.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8000); });
      server.stdout?.on("data", (data: Buffer) => {
        output = (output + data.toString()).slice(-8000);
        if (output.includes("Ready to accept connections")) { clearTimeout(timer); resolve(); }
      });
    });
  });
  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise<void>(resolve => server.once("exit", () => resolve()));
      server.kill("SIGTERM");
      await exited;
    }
  });
  beforeEach(async () => {
    clearMemory();
    vi.stubEnv("NODE_ENV", "test");
    await redis(["FLUSHDB"]);
    vi.stubGlobal("fetch", restTransport);
  });
  afterEach(() => { clearMemory(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("preserves submissions and decisions across workers and loss of process memory", async () => {
    const first = createReportRepository(config);
    const report = await first.create({ ...submission, details: "引用 / \\" + '"details"' });
    clearMemory();
    const second = createReportRepository(config);
    expect(await second.get(report.id)).toEqual(report);
    const reviewed = await second.review({
      reportId: report.id, expectedVersion: report.version, action: "warn",
      notes: "Needs a human follow-up", reviewerId: "moderator",
    });
    clearMemory();
    expect(await createReportRepository(config).get(report.id)).toEqual(reviewed);
    expect((await first.query({ status: "actioned" })).stats).toEqual({
      pending: 0, reviewed: 0, actioned: 1, dismissed: 0,
    });
    expect(globalStore.__jfp_content_report_store__).toBeUndefined();
  });

  it("atomically rejects simultaneous duplicate submissions from different workers", async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () =>
      createReportRepository(config).create(submission)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ReportDuplicateError);
    }
    expect((await createReportRepository(config).query()).pagination.total).toBe(1);
  });

  it("retains every distinct report during concurrent intake", async () => {
    const reports = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      createReportRepository(config).create({
        ...submission, contentId: "concurrent-" + index, reporter: { id: "reporter-" + index },
      })));
    const page = await createReportRepository(config).query({ limit: 50 });
    expect(new Set(page.reports.map(report => report.id))).toEqual(new Set(reports.map(report => report.id)));
    expect(page.stats.pending).toBe(12);
    expect(page.pagination.total).toBe(12);
  });

  it("allows only one competing reviewer to record a decision from the same version", async () => {
    const repository = createReportRepository(config);
    const report = await repository.create(submission);
    const decisions = [
      { action: "dismiss" as const, notes: "False positive", reviewerId: "moderator-a" },
      { action: "remove" as const, notes: "Confirmed violation", reviewerId: "moderator-b" },
    ];
    const results = await Promise.allSettled(decisions.map(decision =>
      createReportRepository(config).review({
        reportId: report.id, expectedVersion: report.version, ...decision,
      })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failed = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(ReportConflictError);
    const won = results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<ContentReport>;
    expect(await repository.get(report.id)).toEqual(won.value);
    expect(won.value.version).not.toBe(report.version);
  });

  it("reports partial bulk conflicts and commits every successful disposition together", async () => {
    const repository = createReportRepository(config);
    const first = await repository.create(submission);
    const second = await repository.create({ ...submission, contentId: "second" });
    const stale = await repository.create({ ...submission, contentId: "stale" });
    const processed = await repository.review({
      reportId: stale.id, expectedVersion: stale.version, action: "warn", notes: "Earlier review", reviewerId: "previous",
    });
    const results = await repository.reviewMany({
      items: [
        { reportId: first.id, expectedVersion: first.version },
        { reportId: stale.id, expectedVersion: stale.version },
        { reportId: "missing", expectedVersion: crypto.randomUUID() },
        { reportId: second.id, expectedVersion: second.version },
      ],
      action: "remove", reason: "Confirmed violations", reviewerId: "moderator",
    });
    expect(results.map(result => result.success)).toEqual([true, false, false, true]);
    expect(results[1]).toMatchObject({ error: "report_conflict" });
    expect(results[2]).toMatchObject({ error: "report_not_found" });
    const snapshot = await repository.query({ status: "all" });
    expect(snapshot.stats.actioned).toBe(3);
    for (const report of snapshot.reports.filter(item => item.id !== stale.id)) {
      expect(report).toMatchObject({ action: "remove", reviewNotes: "Confirmed violations", reviewedBy: "moderator" });
    }
    expect(await repository.get(stale.id)).toEqual(processed);
    expect(await repository.reviewMany({
      items: [{ reportId: stale.id, expectedVersion: processed!.version }],
      action: "dismiss", reviewerId: "moderator",
    })).toMatchObject([{ success: false, error: "report_already_processed" }]);
  });

  it("does not overwrite a bulk winner with a simultaneously submitted single decision", async () => {
    const repository = createReportRepository(config);
    const report = await repository.create(submission);
    const item = { reportId: report.id, expectedVersion: report.version };
    const results = await Promise.allSettled([
      createReportRepository(config).review({ ...item, action: "dismiss", notes: "Single", reviewerId: "single" }),
      createReportRepository(config).reviewMany({ items: [item], action: "remove", reason: "Bulk", reviewerId: "bulk" }),
    ]);
    const stored = await repository.get(report.id);
    if (stored?.reviewedBy === "single") {
      expect(stored.reviewNotes).toBe("Single");
      expect(results[1]).toMatchObject({ status: "fulfilled", value: [{ success: false, error: "report_conflict" }] });
    } else {
      expect(stored).toMatchObject({ reviewedBy: "bulk", reviewNotes: "Bulk", action: "remove" });
      expect(results[0]).toMatchObject({ status: "rejected", reason: expect.any(ReportConflictError) });
    }
  });

  it("fails closed on corrupt persisted records without replacing the catalog", async () => {
    const repository = createReportRepository(config);
    const report = await repository.create(submission);
    await redis(["HSET", catalogKey, "report:" + report.id, JSON.stringify({ ...report, version: "corrupt" })]);
    const original = await redis(["HGETALL", catalogKey]);
    await expect(repository.query()).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    await expect(repository.create({ ...submission, contentId: "new" })).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    expect(await redis(["HGETALL", catalogKey])).toEqual(original);
  });

  it("does not replay a successful write when the connection loses its acknowledgment", async () => {
    let writes = 0;
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body)) as Array<string | number>;
      const response = await restTransport(url, init);
      if (args[0] === "EVAL") { writes++; throw new Error("Connection lost after Redis committed"); }
      return response;
    });
    await expect(createReportRepository(config).create(submission)).rejects.toBeInstanceOf(ReportStoreUnavailableError);
    expect(writes).toBe(1);
    vi.stubGlobal("fetch", restTransport);
    const saved = await createReportRepository(config).query();
    expect(saved.pagination.total).toBe(1);
    await expect(createReportRepository(config).create(submission)).rejects.toMatchObject({
      name: "ReportDuplicateError", reportId: saved.reports[0].id,
    });
  });

  it("reads queue rows, filtered total and stats with one Redis snapshot", async () => {
    const repository = createReportRepository(config);
    const report = await repository.create(submission);
    await repository.create({ ...submission, contentId: "second" });
    await repository.review({
      reportId: report.id, expectedVersion: report.version, action: "dismiss", reviewerId: "moderator",
    });
    const transport = vi.fn(restTransport);
    vi.stubGlobal("fetch", transport);
    const pending = await repository.query({ status: "pending", limit: 1 });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual(["HGETALL", catalogKey]);
    expect(pending.reports).toHaveLength(1);
    expect(pending.pagination).toEqual({ page: 1, limit: 1, total: 1, totalPages: 1 });
    expect(pending.stats).toEqual({ pending: 1, dismissed: 1, actioned: 0, reviewed: 0 });
  });
});


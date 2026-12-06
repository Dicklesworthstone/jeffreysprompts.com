/** @vitest-environment node */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAppealRepository, AppealConflictError, AppealInputError, AppealStoreUnavailableError,
} from "./appeal-repository";
import { createModerationRepository } from "./action-repository";
import type { ModerationAction } from "./action-store";

const visitor = "f4caa14b-23bc-4e0a-8889-7dd88601d50d";
const explanation = "Please reconsider the original context of my contribution. I believe the review missed important information and would appreciate another look.";
const config = { url: "https://appeals-redis.test", token: "appeals-test-token" };
const appealKey = "jfp:{moderation:v1}:appeals";
const actionKey = "jfp:{moderation:v1}:records";
function clearMemory() {
  const global = globalThis as unknown as Record<string, unknown>;
  delete global.__jfp_moderation_action_store__;
  delete global.__jfp_moderation_appeal_repository__;
}
function submission(action: ModerationAction) {
  return { actionId: action.id, userId: action.userId, userEmail: "visitor@example.com", explanation };
}
async function createAction(settings = {}, owner = visitor) {
  return createModerationRepository(settings).create({
    userId: owner, actionType: "ban", reason: "spam", performedBy: "original-admin",
  });
}

describe("durable appeal repository behavior", () => {
  beforeEach(() => {
    clearMemory();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("keeps a stable private token and ownership across independent repository callers", async () => {
    const action = await createAction();
    const first = await createAppealRepository({}).create(submission(action));
    expect(first.accessToken).toMatch(/^[a-f0-9]{64}$/);
    expect(first.approvalPending).toBe(false);
    const second = createAppealRepository({});
    expect(await second.byAction(action.id)).toEqual(first);
    first.explanation = "A caller cannot overwrite stored evidence.";
    expect((await second.get(first.id))?.explanation).toBe(explanation);
    await expect(second.create({ ...submission(action), userId: "another-visitor" })).rejects.toBeInstanceOf(AppealInputError);
  });

  it("accepts only one appeal for an action during concurrent submissions", async () => {
    const action = await createAction();
    const results = await Promise.allSettled([
      createAppealRepository({}).create(submission(action)),
      createAppealRepository({}).create(submission(action)),
    ]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(value => value.status === "rejected")).toHaveLength(1);
    const queue = await createAppealRepository({}).query({ status: "all" });
    expect(queue.pagination.total).toBe(1);
    expect(await createAppealRepository({}).byAction(action.id)).toEqual(queue.appeals[0]);
  });

  it("uses the original action date rather than a submitted date to enforce the appeal window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const action = await createAction();
    vi.setSystemTime(new Date("2030-01-09T00:00:00.000Z"));
    await expect(createAppealRepository({}).create({
      ...submission(action), actionCreatedAt: new Date().toISOString(),
    })).rejects.toBeInstanceOf(AppealConflictError);
    expect((await createAppealRepository({}).query()).pagination.total).toBe(0);
  });

  it("returns consistent filtered pages and statistics, including open reviews", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const repository = createAppealRepository({});
    const ids: string[] = [];
    for (let index = 0; index < 23; index++) {
      vi.setSystemTime(new Date(Date.UTC(2030, 0, 1, 0, 0, index)));
      ids.push((await repository.create(submission(await createAction()))).id);
    }
    await repository.review({ appealId: ids[0], reviewedBy: "reviewer", decision: { status: "under_review" } });
    await repository.review({ appealId: ids[1], reviewedBy: "reviewer", decision: { status: "denied", adminResponse: "Original decision upheld." } });
    const first = await repository.query({ status: "open", sort: "deadline", limit: 20, page: 1 });
    const last = await repository.query({ status: "open", sort: "deadline", limit: 20, page: 2 });
    expect(first.pagination).toEqual({ page: 1, limit: 20, total: 22, totalPages: 2 });
    expect(last.appeals).toHaveLength(2);
    expect(first.appeals[0].id).toBe(ids[0]);
    expect(new Set([...first.appeals, ...last.appeals].map(value => value.id)).size).toBe(22);
    expect(first.stats).toMatchObject({ total: 23, pending: 21, underReview: 1, denied: 1, approved: 0 });
  });

  it("reverses the actual action and preserves original decision metadata on resumed completion", async () => {
    const action = await createAction();
    const repository = createAppealRepository({});
    const appeal = await repository.create(submission(action));
    const result = await repository.review({
      appealId: appeal.id, reviewedBy: "first-admin",
      decision: { status: "approved", reverseAction: true, adminResponse: "The additional context resolves this concern." },
    });
    expect(result).toMatchObject({ actionReversed: true, appeal: { status: "approved", approvalPending: false, reviewedBy: "first-admin" } });
    expect(await createModerationRepository({}).state(visitor)).toMatchObject({ status: { status: "active" } });
    expect(await repository.review({
      appealId: appeal.id, reviewedBy: "second-admin", decision: { resumeApproval: true },
    })).toEqual(result);
    expect((await createModerationRepository({}).get(action.id))?.reversedBy).toBe("appeal:first-admin");
  });

  it("keeps approval without reversal explicit and leaves the restriction enforced", async () => {
    const action = await createAction();
    const repository = createAppealRepository({});
    const appeal = await repository.create(submission(action));
    const result = await repository.review({
      appealId: appeal.id, reviewedBy: "admin",
      decision: { status: "approved", reverseAction: false, adminResponse: "Appeal accepted without changing this restriction." },
    });
    expect(result).toMatchObject({ actionReversed: false, appeal: { status: "approved", approvalPending: false } });
    expect((await createModerationRepository({}).get(action.id))?.reversedAt).toBeNull();
    await expect(repository.review({ appealId: appeal.id, reviewedBy: "admin", decision: { resumeApproval: true } })).rejects.toBeInstanceOf(AppealConflictError);
  });

  it("does not permit opposing final decisions to overtake one another", async () => {
    const repository = createAppealRepository({});
    const appeal = await repository.create(submission(await createAction()));
    const results = await Promise.allSettled([
      repository.review({ appealId: appeal.id, reviewedBy: "approve-admin", decision: { status: "approved", reverseAction: true, adminResponse: "Approved after review." } }),
      createAppealRepository({}).review({ appealId: appeal.id, reviewedBy: "deny-admin", decision: { status: "denied", adminResponse: "Original action upheld." } }),
    ]);
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    const stored = await repository.get(appeal.id);
    expect((await createModerationRepository({}).state(visitor)).status.status).toBe(stored?.status === "approved" ? "active" : "banned");
  });

  it("never substitutes development records for missing production storage", async () => {
    const action = await createAction();
    const appeal = await createAppealRepository({}).create(submission(action));
    vi.stubEnv("NODE_ENV", "production");
    const production = createAppealRepository({});
    await expect(production.get(appeal.id)).rejects.toBeInstanceOf(AppealStoreUnavailableError);
    await expect(production.query()).rejects.toBeInstanceOf(AppealStoreUnavailableError);
    await expect(production.review({ appealId: appeal.id, reviewedBy: "admin", decision: { resumeApproval: true } })).rejects.toBeInstanceOf(AppealStoreUnavailableError);
  });

  it.each(["", "not-json", JSON.stringify({ version: 1, entries: [] })])("fails closed on a corrupt queue value %j", async raw => {
    const transport = vi.fn().mockResolvedValue(Response.json({ result: raw }));
    vi.stubGlobal("fetch", transport);
    await expect(createAppealRepository(config).query()).rejects.toBeInstanceOf(AppealStoreUnavailableError);
  });

  it.each([{ url: config.url }, { token: config.token }, { url: "", token: "" }, { url: "http://unsafe.test", token: "token" }])(
    "rejects incomplete or unsafe configuration without a memory fallback: %j", async settings => {
      const transport = vi.fn();
      vi.stubGlobal("fetch", transport);
      await expect(createAppealRepository(settings).query()).rejects.toBeInstanceOf(AppealStoreUnavailableError);
      expect(transport).not.toHaveBeenCalled();
    }
  );
});

// Execute the production Lua against a dedicated real Redis instance. Only
// its HTTP transport is adapted, including faults after Redis accepted writes.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);
describe.skipIf(!redisServerPath || !redisCliPath)("appeal queue with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];
  let fault: "create_ack" | "intent_ack" | "reversal_before" | "reversal_ack" | "final_ack" | null = null;
  let reversalWrites = 0;
  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [...connectionArgs, "-2", "--json", ...args.map(String)], {
      timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }
  async function transport(url: unknown, init?: RequestInit) {
    expect(url).toBe(config.url);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    const args = JSON.parse(String(init?.body)) as Array<string | number>;
    const reversing = args[0] === "EVAL" && args[3] === actionKey && args[9] === "reverse";
    const writingAppeal = args[0] === "EVAL" && args[3] === appealKey && String(args[1]).includes("redis.call('HSET'");
    let written: { approvalIntent: unknown; reversalConfirmed: boolean; appeal: { status: string } } | undefined;
    if (writingAppeal) written = JSON.parse(String(args[7]));
    if (reversing && fault === "reversal_before") {
      fault = null;
      return new Response("Temporarily unavailable", { status: 503 });
    }
    if (reversing) reversalWrites++;
    const result = await redis(args);
    if ((fault === "create_ack" && written?.appeal.status === "pending" && args[5] === "") ||
        (fault === "intent_ack" && written?.approvalIntent) ||
        (fault === "reversal_ack" && reversing) ||
        (fault === "final_ack" && written?.reversalConfirmed && written.appeal.status === "approved")) {
      fault = null;
      return new Response("Acknowledgment lost", { status: 503 });
    }
    return Response.json({ result });
  }
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-appeal-redis-test-"));
    const socket = join(directory, "redis.sock");
    let listenArgs = ["--port", "0", "--unixsocket", socket];
    connectionArgs = ["-s", socket];
    if (process.env.JFP_TEST_REDIS_TRANSPORT === "tcp") {
      const probe = createServer();
      await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", () => resolve()); });
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("No loopback port allocated");
      const port = String(address.port);
      await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      listenArgs = ["--bind", "127.0.0.1", "--port", port];
      connectionArgs = ["-h", "127.0.0.1", "-p", port];
    }
    server = spawn(redisServerPath!, [...listenArgs, "--save", "", "--appendonly", "no", "--dir", directory], { stdio: ["ignore", "pipe", "pipe"] });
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
    await redis(["FLUSHDB"]);
    fault = null;
    reversalWrites = 0;
    vi.stubGlobal("fetch", transport);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("retains submissions, tokens, queue state and unique-action ownership across worker replacement", async () => {
    const action = await createAction(config);
    const first = createAppealRepository(config);
    const saved = await first.create(submission(action));
    clearMemory();
    const second = createAppealRepository(config);
    expect(await second.get(saved.id)).toEqual(saved);
    expect(await second.byAction(action.id)).toEqual(saved);
    expect((await second.query({ status: "open" })).appeals).toEqual([saved]);
    await expect(second.create(submission(action))).rejects.toBeInstanceOf(AppealConflictError);
  });

  it("recovers the original token after Redis accepts a submission but its acknowledgment is lost", async () => {
    const action = await createAction(config);
    fault = "create_ack";
    await expect(createAppealRepository(config).create(submission(action))).rejects.toBeInstanceOf(AppealStoreUnavailableError);
    clearMemory();
    const replacement = createAppealRepository(config);
    const recovered = await replacement.byAction(action.id);
    expect(recovered).toMatchObject({ actionId: action.id, userId: visitor, explanation });
    expect(recovered?.accessToken).toMatch(/^[a-f0-9]{64}$/);
    expect((await replacement.query({ status: "all" })).appeals).toEqual([recovered]);
  });

  it("keeps only one submission when independent workers race for the same action", async () => {
    const action = await createAction(config);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => createAppealRepository(config).create(submission(action))));
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect((await createAppealRepository(config).query({ status: "all" })).pagination.total).toBe(1);
  });

  it.each(["intent_ack", "reversal_before", "reversal_ack", "final_ack"] as const)(
    "resumes after %s using only the saved decision and a new worker", async failure => {
      const action = await createAction(config);
      const repository = createAppealRepository(config);
      const appeal = await repository.create(submission(action));
      fault = failure;
      await expect(repository.review({
        appealId: appeal.id, reviewedBy: "original-reviewer",
        decision: { status: "approved", reverseAction: true, adminResponse: "The original saved approval response." },
      })).rejects.toThrow();
      clearMemory();
      const replacement = createAppealRepository(config);
      const before = await replacement.get(appeal.id);
      if (failure !== "final_ack") {
        expect(before).toMatchObject({ status: "under_review", approvalPending: true, reviewedBy: "original-reviewer" });
        expect((await replacement.query({ status: "open" })).appeals).toHaveLength(1);
        await expect(replacement.review({
          appealId: appeal.id, reviewedBy: "another-reviewer", decision: { status: "denied", adminResponse: "A conflicting denial." },
        })).rejects.toBeInstanceOf(AppealConflictError);
      }
      const resumed = await replacement.review({ appealId: appeal.id, reviewedBy: "replacement-reviewer", decision: { resumeApproval: true } });
      expect(resumed).toMatchObject({
        actionReversed: true,
        appeal: { status: "approved", approvalPending: false, reviewedBy: "original-reviewer", adminResponse: "The original saved approval response." },
      });
      expect((await createModerationRepository(config).get(action.id))).toMatchObject({
        reversedBy: "appeal:original-reviewer", reversalReason: "Appeal approved: The original saved approval response.",
      });
      expect(reversalWrites).toBe(1);
      expect((await replacement.query({ status: "open" })).appeals).toHaveLength(0);
    }
  );

  it("blocks a conflicting decision while allowing concurrent resumptions to preserve the first audit", async () => {
    const action = await createAction(config);
    const repository = createAppealRepository(config);
    const appeal = await repository.create(submission(action));
    fault = "reversal_before";
    await expect(repository.review({
      appealId: appeal.id, reviewedBy: "first-reviewer",
      decision: { status: "approved", reverseAction: true, adminResponse: "Saved original response." },
    })).rejects.toThrow();
    const results = await Promise.all([
      createAppealRepository(config).review({ appealId: appeal.id, reviewedBy: "second-reviewer", decision: { resumeApproval: true } }),
      createAppealRepository(config).review({ appealId: appeal.id, reviewedBy: "third-reviewer", decision: { resumeApproval: true } }),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.appeal.reviewedBy).toBe("first-reviewer");
  });

  it("does not reinterpret a corrupt empty queue as an empty database", async () => {
    await redis(["HSET", appealKey, "index", ""]);
    const repository = createAppealRepository(config);
    await expect(repository.query()).rejects.toBeInstanceOf(AppealStoreUnavailableError);
    const action = await createAction(config);
    await expect(repository.create(submission(action))).rejects.toBeInstanceOf(AppealStoreUnavailableError);
    expect(await redis(["HGET", appealKey, "index"])).toBe("");
  });
});

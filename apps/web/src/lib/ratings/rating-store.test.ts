import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createRatingStore,
  getRatingSummary,
  getUserRating,
  RatingStoreUnavailableError,
  submitRating,
} from "./rating-store";

function clearMemoryStore() {
  (globalThis as unknown as Record<string, unknown>)["__jfp_rating_store__"] = undefined;
}

describe("rating store", () => {
  beforeEach(clearMemoryStore);
  it("returns empty summary when no ratings exist", async () => {
    const summary = await getRatingSummary({
      contentType: "prompt",
      contentId: "prompt-empty",
    });

    expect(summary.total).toBe(0);
    expect(summary.upvotes).toBe(0);
    expect(summary.downvotes).toBe(0);
    expect(summary.approvalRate).toBe(0);
    expect(summary.lastUpdated).toBeNull();
  });

  it("tracks votes and lastUpdated for a content item", async () => {
    const first = await submitRating({
      contentType: "prompt",
      contentId: "prompt-alpha",
      userId: "user-1",
      value: "up",
    });

    const second = await submitRating({
      contentType: "prompt",
      contentId: "prompt-alpha",
      userId: "user-2",
      value: "down",
    });

    expect(first.summary.total).toBe(1);
    expect(second.summary.total).toBe(2);
    expect(second.summary.upvotes).toBe(1);
    expect(second.summary.downvotes).toBe(1);
    expect(second.summary.lastUpdated).toBe(second.rating.updatedAt);
  });

  it("overwrites an existing user's rating without inflating totals", async () => {
    const initial = await submitRating({
      contentType: "prompt",
      contentId: "prompt-beta",
      userId: "user-3",
      value: "up",
    });

    const updated = await submitRating({
      contentType: "prompt",
      contentId: "prompt-beta",
      userId: "user-3",
      value: "down",
    });

    expect(initial.summary.total).toBe(1);
    expect(updated.summary.total).toBe(1);
    expect(updated.summary.upvotes).toBe(0);
    expect(updated.summary.downvotes).toBe(1);
    expect(await getUserRating({
      contentType: "prompt",
      contentId: "prompt-beta",
      userId: "user-3",
    })).toBe("down");
  });
});

const redisConfig = { url: "https://ratings-redis.test", token: "test-ratings-token" };
const target = { contentType: "prompt" as const, contentId: "persisted-prompt" };
const submission = { ...target, userId: "reader", value: "up" as const };

describe("rating persistence failure handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { url: redisConfig.url },
    { token: redisConfig.token },
    { url: "", token: "" },
    { url: "http://ratings-redis.test", token: redisConfig.token },
    { url: "https://user:password@ratings-redis.test", token: redisConfig.token },
    { url: "https://ratings-redis.test?token=secret", token: redisConfig.token },
  ])("does not invent a memory store for incomplete or unsafe configuration %j", async (config) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = createRatingStore(config);
    await expect(client.submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.getRatingSummary(target)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { body: "offline", status: 503 },
    { body: JSON.stringify({ error: "Redis failed" }), status: 200 },
    { body: JSON.stringify({ result: true }), status: 200 },
    { body: JSON.stringify({ result: [null, "1", "0", "2026-01-01T00:00:00.000Z"] }), status: 200 },
    { body: "not json", status: 200 },
  ])("never acknowledges a failed or malformed write %j", async ({ body, status }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(createRatingStore(redisConfig).submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds stalled requests and does not retry an ambiguous network failure", async () => {
    vi.useFakeTimers();
    const stalled = vi.fn((_url, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    vi.stubGlobal("fetch", stalled);
    const client = createRatingStore(redisConfig);
    const pending = expect(client.getRatingSummary(target)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(stalled).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    const disconnected = vi.fn().mockRejectedValue(new Error("connection closed after write"));
    vi.stubGlobal("fetch", disconnected);
    await expect(client.submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["-1", "0", "2026-01-01T00:00:00.000Z"],
    ["1e0", "0", "2026-01-01T00:00:00.000Z"],
    ["9007199254740992", "0", "2026-01-01T00:00:00.000Z"],
    ["1", "0", null],
    ["1", "0", "not a date"],
    ["0", "0", "2026-01-01T00:00:00.000Z"],
  ])("rejects malformed stored summary %j", async (up, down, lastUpdated) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: [up, down, lastUpdated] }))));
    await expect(createRatingStore(redisConfig).getRatingSummary(target)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
  });

  it("rejects malformed and mismatched per-user records", async () => {
    const valid = {
      ...submission, id: JSON.stringify([submission.contentType, submission.contentId, submission.userId]),
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    };
    for (const record of [{}, { ...valid, userId: "different-reader" }, { ...valid, value: "invalid" }, { ...valid, createdAt: "invalid" }]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: JSON.stringify(record) }))));
      await expect(createRatingStore(redisConfig).getUserRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    }
  });

  it("rejects failed and incomplete pipelines without returning partial summaries", async () => {
    for (const result of [
      [{ result: [null, null, null] }],
      [{ result: [null, null, null] }, { error: "Redis failed" }],
      [{ result: [null, null, null] }, { result: ["1", "0", "invalid"] }],
    ]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(result))));
      await expect(createRatingStore(redisConfig).getRatingSummaries([target, { ...target, contentId: "other" }]))
        .rejects.toBeInstanceOf(RatingStoreUnavailableError);
    }
  });
});

// Run the shipped Lua against a real isolated Redis; adapt only its REST transport.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);

describe.skipIf(!redisServerPath || !redisCliPath)("rating persistence with real Redis", () => {
  let server: ChildProcess;
  let socket: string;
  let connectionArgs: string[];

  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [...connectionArgs, "--json", ...args.map(String)], {
      timeout: 5_000, maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }

  const restTransport = async (url: unknown, init?: RequestInit) => {
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${redisConfig.token}`);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(String(init?.body));
    let response: unknown;
    if (url === `${redisConfig.url}/pipeline`) {
      const commands = body as Array<Array<string | number>>;
      const rows: Array<{ result: unknown }> = [];
      // Bound transport subprocesses while preserving real Redis responses and
      // the production pipeline's order; vote-concurrency tests remain parallel.
      for (let offset = 0; offset < commands.length; offset += 8) {
        rows.push(...await Promise.all(commands.slice(offset, offset + 8)
          .map(async (command) => ({ result: await redis(command) }))));
      }
      response = rows;
    } else {
      expect(url).toBe(redisConfig.url);
      response = { result: await redis(body) };
    }
    return new Response(JSON.stringify(response), { headers: { "Content-Type": "application/json" } });
  };

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-rating-redis-"));
    socket = join(directory, "redis.sock");
    let listenArgs = ["--port", "0", "--unixsocket", socket];
    connectionArgs = ["-s", socket];
    // Some executors permit loopback TCP but do not provide Unix-domain sockets.
    if (process.env.JFP_TEST_REDIS_TRANSPORT === "tcp") {
      const probe = createServer();
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => resolve());
      });
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("No loopback port allocated");
      const port = String(address.port);
      await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
      listenArgs = ["--bind", "127.0.0.1", "--port", port];
      connectionArgs = ["-h", "127.0.0.1", "-p", port];
    }
    server = spawn(redisServerPath!, [
      ...listenArgs, "--save", "", "--appendonly", "no", "--dir", directory,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Redis did not become ready")), 5_000);
      server.once("error", (error) => { clearTimeout(timer); reject(error); });
      server.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Redis exited: ${code}\n${output}`)); });
      server.stderr?.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8_000); });
      server.stdout?.on("data", (data: Buffer) => {
        output = (output + data.toString()).slice(-8_000);
        if (data.toString().includes("Ready to accept connections")) { clearTimeout(timer); resolve(); }
      });
    });
  });

  beforeEach(async () => {
    await redis(["FLUSHDB"]);
    clearMemoryStore();
    vi.stubGlobal("fetch", vi.fn(restTransport));
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    if (!server?.pid || server.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      server.once("exit", () => resolve());
      server.kill("SIGTERM");
    });
  });

  it("reads votes and changes them across independent clients after memory is cleared", async () => {
    const first = createRatingStore(redisConfig);
    const initial = await first.submitRating(submission);
    clearMemoryStore();
    const restarted = createRatingStore(redisConfig);
    expect(await restarted.getUserRating(submission)).toBe("up");
    expect(await restarted.getRatingSummary(target)).toEqual(initial.summary);
    const changed = await restarted.submitRating({ ...submission, value: "down" });
    expect(changed.rating.createdAt).toBe(initial.rating.createdAt);
    expect(changed.summary).toMatchObject({ upvotes: 0, downvotes: 1, total: 1, approvalRate: 0 });
    expect(await first.getUserRating(submission)).toBe("down");
    expect(await first.getRatingSummary(target)).toEqual(changed.summary);
    expect(await createRatingStore({}).getRatingSummary(target)).toMatchObject({ total: 0 });
  });

  it("counts concurrent distinct voters exactly once and serializes repeated votes and changes", async () => {
    const first = createRatingStore(redisConfig);
    const second = createRatingStore(redisConfig);
    await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).submitRating({
      ...target, userId: `reader-${index}`, value: index % 2 ? "up" : "down",
    })));
    expect(await first.getRatingSummary(target)).toMatchObject({ upvotes: 20, downvotes: 20, total: 40, approvalRate: 50 });
    await Promise.all(Array.from({ length: 30 }, (_, index) => (index % 2 ? first : second).submitRating({
      ...target, userId: "reader-0", value: "up",
    })));
    expect(await second.getRatingSummary(target)).toMatchObject({ upvotes: 21, downvotes: 19, total: 40 });
    await Promise.all(Array.from({ length: 30 }, (_, index) => (index % 2 ? first : second).submitRating({
      ...target, userId: "reader-0", value: index % 2 ? "up" : "down",
    })));
    const finalVote = await first.getUserRating({ ...target, userId: "reader-0" });
    const finalSummary = await second.getRatingSummary(target);
    expect(finalSummary.total).toBe(40);
    expect(finalSummary.upvotes).toBe(finalVote === "up" ? 21 : 20);
    expect(finalSummary.downvotes).toBe(finalVote === "down" ? 20 : 19);
  });

  it("keeps content types and IDs containing delimiters independent", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating({ contentType: "prompt", contentId: "a:b", userId: "c", value: "up" });
    await client.submitRating({ contentType: "prompt", contentId: "a", userId: "b:c", value: "down" });
    await client.submitRating({ contentType: "bundle", contentId: "a:b", userId: "c", value: "down" });
    expect(await client.getRatingSummary({ contentType: "prompt", contentId: "a:b" })).toMatchObject({ upvotes: 1, downvotes: 0 });
    expect(await client.getUserRating({ contentType: "prompt", contentId: "a", userId: "b:c" })).toBe("down");
    expect(await client.getRatingSummary({ contentType: "bundle", contentId: "a:b" })).toMatchObject({ upvotes: 0, downvotes: 1 });
  });

  it("reads ordered summaries in bounded pipelines, including empty and duplicate targets", async () => {
    const client = createRatingStore(redisConfig);
    const saved = await client.submitRating(submission);
    vi.mocked(fetch).mockClear();
    expect(await client.getRatingSummaries([])).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    const targets = Array.from({ length: 101 }, (_, index) => ({ ...target, contentId: `unrated-${index}` }));
    targets[0] = target;
    targets[100] = target;
    const summaries = await client.getRatingSummaries(targets);
    expect(summaries).toHaveLength(101);
    expect(summaries[0]).toEqual(saved.summary);
    expect(summaries[100]).toEqual(saved.summary);
    expect(summaries[1]).toMatchObject({ contentId: "unrated-1", total: 0, lastUpdated: null });
    expect(vi.mocked(fetch).mock.calls.map((call) => JSON.parse(String(call[1]?.body)).length)).toEqual([100, 1]);
  });

  it.each(["-1", "1.5", "1e0", "invalid", "9007199254740992", "2"])("rejects corrupt counters %s before changing votes", async (invalid) => {
    const client = createRatingStore(redisConfig);
    await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    await redis(["HSET", keys[0], "upvotes", invalid]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, value: "down" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
  });

  it.each([
    { createdAt: "invalid" }, { updatedAt: "2026-02-30T00:00:00.000Z" },
    { userId: "different-reader" }, { value: "invalid" },
  ])("rejects corrupt existing vote metadata before any mutation %j", async (invalid) => {
    const client = createRatingStore(redisConfig);
    const { rating } = await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    const fields = await redis(["HKEYS", keys[0]]) as string[];
    const field = fields.find((value) => value.startsWith("vote:"))!;
    await redis(["HSET", keys[0], field, JSON.stringify({ ...rating, ...invalid })]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, value: "down" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
  });

  it("rejects incomplete summary records and incompatible Redis types without writing", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    await redis(["HDEL", keys[0], "lastUpdated"]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, userId: "new-reader" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
    await redis(["SET", keys[0], "incompatible value"]);
    await expect(client.submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["GET", keys[0]])).toBe("incompatible value");
  });

  it("rejects a corrupt lastUpdated timestamp without changing any vote", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    await redis(["HSET", keys[0], "lastUpdated", "2026-02-30T00:00:00.000Z"]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, userId: "new-reader" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
  });

  it("preserves durable votes through an outage and never invents local success", async () => {
    const client = createRatingStore(redisConfig);
    const initial = await client.submitRating(submission);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("backend unavailable")));
    await expect(client.getRatingSummary(target)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.getUserRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.submitRating({ ...submission, value: "down" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await createRatingStore({}).getRatingSummary(target)).toMatchObject({ total: 0 });
    vi.stubGlobal("fetch", vi.fn(restTransport));
    expect(await createRatingStore(redisConfig).getUserRating(submission)).toBe("up");
    expect(await client.getRatingSummary(target)).toEqual(initial.summary);
  });
});

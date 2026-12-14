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
  RatingVoteConflictError,
  submitRating,
  removeRating,
} from "./rating-store";

function clearMemoryStore() {
  (globalThis as unknown as Record<string, unknown>)["__jfp_rating_store__"] = undefined;
}

async function exerciseVoteAdmission(first: ReturnType<typeof createRatingStore>, second: ReturnType<typeof createRatingStore>) {
  const item = { contentType: "prompt" as const, contentId: "cookie-rotation" };
  const owner = { ...item, userId: "original-reader", clientFingerprint: "first-browser-network" };
  const initial = await first.submitRating({ ...owner, value: "up" });
  expect(initial.rating).not.toHaveProperty("clientFingerprint");
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(second.submitRating({ ...owner, userId: `new-cookie-${attempt}`, value: "down" }))
      .rejects.toBeInstanceOf(RatingVoteConflictError);
  }
  expect(await second.getUserRating({ ...item, userId: "new-cookie-0" })).toBeNull();
  // Matching network evidence can neither retrieve nor withdraw the old vote.
  expect((await second.removeRating({ ...item, userId: "new-cookie-0" })).summary).toEqual(initial.summary);

  const other = { ...item, userId: "other-reader", clientFingerprint: "second-browser-network" };
  await second.submitRating({ ...other, value: "up" });
  // Signed owners retain control when they move networks, including into a
  // network already represented by another visitor. Their first claim stays.
  const changed = await first.submitRating({ ...owner, clientFingerprint: other.clientFingerprint, value: "down" });
  expect(changed.summary).toMatchObject({ upvotes: 1, downvotes: 1, total: 2 });
  expect(changed.rating.createdAt).toBe(initial.rating.createdAt);
  await expect(second.submitRating({ ...owner, userId: "reset-after-network-change", value: "up" }))
    .rejects.toBeInstanceOf(RatingVoteConflictError);

  // Removing the signed owner's vote releases only that admission claim.
  expect((await first.removeRating(owner)).summary).toMatchObject({ upvotes: 1, downvotes: 0, total: 1 });
  await second.submitRating({ ...owner, userId: "new-owner", value: "down" });
  await expect(first.submitRating({ ...other, userId: "reset-other", value: "down" }))
    .rejects.toBeInstanceOf(RatingVoteConflictError);
  await first.removeRating(other);
  expect((await second.removeRating({ ...owner, userId: "new-owner" })).summary)
    .toMatchObject({ total: 0, lastUpdated: null });

  // A claim is scoped to one content item; ratings elsewhere remain available.
  await second.submitRating({ ...owner, value: "up" });
  expect((await first.submitRating({ ...owner, contentType: "bundle", value: "up" })).summary.total).toBe(1);
  expect((await first.submitRating({ ...owner, contentId: "another-prompt", value: "up" })).summary.total).toBe(1);
}

describe("rating store", () => {
  beforeEach(clearMemoryStore);
  it("prevents cookie rotation from multiplying votes without treating a fingerprint as ownership", async () => {
    await exerciseVoteAdmission(createRatingStore({}), createRatingStore({}));
  });

  it("preserves signed ownership for legacy votes with no admission fingerprint", async () => {
    const item = { contentType: "prompt" as const, contentId: "legacy-ratings" };
    const first = createRatingStore({});
    await first.submitRating({ ...item, userId: "legacy-reader", value: "up" });
    await first.submitRating({ ...item, userId: "new-reader", value: "up", clientFingerprint: "shared-network" });
    expect((await first.submitRating({ ...item, userId: "legacy-reader", value: "down", clientFingerprint: "shared-network" })).summary)
      .toMatchObject({ total: 2, upvotes: 1, downvotes: 1 });
    await first.removeRating({ ...item, userId: "legacy-reader" });
    await expect(first.submitRating({ ...item, userId: "reset-reader", value: "up", clientFingerprint: "shared-network" }))
      .rejects.toBeInstanceOf(RatingVoteConflictError);
  });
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

describe("rating removal", () => {
  beforeEach(clearMemoryStore);
  afterEach(() => vi.useRealTimers());

  it("removes only the caller's vote, updates counts and preserves timestamps on a replay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00.000Z"));
    const item = { contentType: "prompt" as const, contentId: "remove-one" };
    await submitRating({ ...item, userId: "reader-one", value: "up" });
    await submitRating({ ...item, userId: "reader-two", value: "down" });

    vi.setSystemTime(new Date("2026-12-01T12:01:00.000Z"));
    const removed = await removeRating({ ...item, userId: "reader-one" });
    expect(removed).toEqual({
      rating: null,
      summary: {
        ...item, upvotes: 0, downvotes: 1, total: 1, approvalRate: 0,
        lastUpdated: "2026-12-01T12:01:00.000Z",
      },
    });
    expect(await getUserRating({ ...item, userId: "reader-one" })).toBeNull();
    expect(await getUserRating({ ...item, userId: "reader-two" })).toBe("down");
    expect(await getRatingSummary(item)).toEqual(removed.summary);

    vi.setSystemTime(new Date("2026-12-01T12:02:00.000Z"));
    expect(await removeRating({ ...item, userId: "reader-one" })).toEqual(removed);
    expect(await removeRating({ ...item, userId: "stranger" })).toEqual(removed);
    expect(await getUserRating({ ...item, userId: "reader-two" })).toBe("down");
  });

  it("preserves existing votes when a module reload adds mutation timestamp metadata", async () => {
    const item = { contentType: "prompt" as const, contentId: "module-reload" };
    await submitRating({ ...item, userId: "first-reader", value: "up" });
    await submitRating({ ...item, userId: "second-reader", value: "down" });
    const before = await getRatingSummary(item);
    const globalStore = globalThis as unknown as Record<string, unknown>;
    const previous = globalStore["__jfp_rating_store__"] as {
      ratings: Map<string, unknown>; order: string[];
    };
    globalStore["__jfp_rating_store__"] = { ratings: previous.ratings, order: previous.order };
    expect(await getRatingSummary(item)).toEqual(before);
    const removed = await removeRating({ ...item, userId: "first-reader" });
    expect(removed.summary).toMatchObject({ upvotes: 0, downvotes: 1, total: 1 });
    expect(await getUserRating({ ...item, userId: "second-reader" })).toBe("down");
  });

  it.each(["up", "down"] as const)("returns to the empty state after the last %s vote and allows rating again", async (value) => {
    const item = { contentType: "prompt" as const, contentId: "remove-last" };
    const owner = { ...item, userId: "only-reader" };
    const empty = await getRatingSummary(item);
    expect(await removeRating(owner)).toEqual({ rating: null, summary: empty });
    await submitRating({ ...owner, value });
    expect(await removeRating(owner)).toEqual({ rating: null, summary: empty });
    expect(await getRatingSummary(item)).toEqual(empty);
    expect(await getUserRating(owner)).toBeNull();
    expect(await removeRating(owner)).toEqual({ rating: null, summary: empty });

    const ratedAgain = await submitRating({ ...owner, value });
    expect(ratedAgain.summary).toMatchObject({ total: 1 });
    expect(await getUserRating(owner)).toBe(value);
  });

  it("keeps other content types and delimiter-containing identities independent", async () => {
    const first = { contentType: "prompt" as const, contentId: "a:b", userId: "c", value: "up" as const };
    const second = { contentType: "prompt" as const, contentId: "a", userId: "b:c", value: "down" as const };
    const bundle = { ...first, contentType: "bundle" as const };
    await submitRating(first);
    await submitRating(second);
    await submitRating(bundle);
    await removeRating(first);
    expect(await getUserRating(first)).toBeNull();
    expect(await getUserRating(second)).toBe("down");
    expect(await getUserRating(bundle)).toBe("up");
  });
});

const redisConfig = { url: "https://ratings-redis.test", token: "test-ratings-token" };
const target = { contentType: "prompt" as const, contentId: "persisted-prompt" };
const submission = { ...target, userId: "reader", value: "up" as const };

describe("rating persistence failure handling", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("refuses production reads and writes without shared storage, even when local votes exist", async () => {
    clearMemoryStore();
    const local = createRatingStore({});
    await local.submitRating(submission);
    const before = await local.getRatingSummary(target);
    vi.stubEnv("NODE_ENV", "production");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const production = createRatingStore({});
    for (const operation of [
      () => production.getUserRating(submission),
      () => production.getRatingSummary(target),
      () => production.getRatingSummaries([target]),
      () => production.submitRating({ ...submission, value: "down" }),
      () => production.removeRating(submission),
    ]) {
      await expect(operation()).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await local.getRatingSummary(target)).toEqual(before);
    expect(await local.getUserRating(submission)).toBe("up");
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
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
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

  it.each([
    { body: "offline", status: 503 },
    { body: JSON.stringify({ error: "Redis failed" }), status: 200 },
    { body: JSON.stringify({ result: true }), status: 200 },
    { body: JSON.stringify({ result: [null, "0", "0", null] }), status: 200 },
    { body: JSON.stringify({ result: [null, "0", "0", "2026-01-01T00:00:00.000Z"] }), status: 200 },
    { body: JSON.stringify({ result: ["unexpected vote", "1", "0", "2026-01-01T00:00:00.000Z"] }), status: 200 },
    { body: "not json", status: 200 },
  ])("never acknowledges a failed or malformed removal %j", async ({ body, status }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(createRatingStore(redisConfig).removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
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
    const removal = expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2_000);
    await removal;
    expect(stalled).toHaveBeenCalledTimes(2);
    vi.useRealTimers();

    const disconnected = vi.fn().mockRejectedValue(new Error("connection closed after write"));
    vi.stubGlobal("fetch", disconnected);
    await expect(client.submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(disconnected).toHaveBeenCalledTimes(1);
    disconnected.mockClear();
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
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

  it("persists admission claims while preserving signed vote ownership across workers", async () => {
    await exerciseVoteAdmission(createRatingStore(redisConfig), createRatingStore(redisConfig));
  });

  it("admits only one concurrent vote for a browser and network after cookie resets", async () => {
    const first = createRatingStore(redisConfig);
    const second = createRatingStore(redisConfig);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) =>
      (index % 2 ? first : second).submitRating({
        ...target, userId: `rotated-${index}`, value: "up", clientFingerprint: "same-client",
      })
    ));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(result => result.status === "rejected");
    expect(rejected).toHaveLength(19);
    for (const result of rejected) expect(result.reason).toBeInstanceOf(RatingVoteConflictError);
    clearMemoryStore();
    expect(await createRatingStore(redisConfig).getRatingSummary(target)).toMatchObject({ upvotes: 1, downvotes: 0, total: 1 });
    await expect(second.submitRating({ ...submission, clientFingerprint: "same-client" }))
      .rejects.toBeInstanceOf(RatingVoteConflictError);
  });

  it("adds admission protection to legacy votes without replacing data or locking out their owners", async () => {
    const client = createRatingStore(redisConfig);
    const initial = await client.submitRating(submission);
    await client.submitRating({ ...submission, userId: "other-legacy", value: "down" });
    const guarded = await client.submitRating({ ...submission, clientFingerprint: "shared-network" });
    expect(guarded.rating.createdAt).toBe(initial.rating.createdAt);
    expect(guarded.summary).toMatchObject({ upvotes: 1, downvotes: 1, total: 2 });
    await expect(client.submitRating({ ...submission, userId: "new-cookie", clientFingerprint: "shared-network" }))
      .rejects.toBeInstanceOf(RatingVoteConflictError);
    const changed = await client.submitRating({ ...submission, userId: "other-legacy", clientFingerprint: "shared-network" });
    expect(changed.summary).toMatchObject({ upvotes: 2, downvotes: 0, total: 2 });
    await client.removeRating({ ...submission, userId: "other-legacy" });
    await expect(client.submitRating({ ...submission, userId: "new-cookie", clientFingerprint: "shared-network" }))
      .rejects.toBeInstanceOf(RatingVoteConflictError);
  });

  it("rejects corrupt admission indexes before changing a persisted vote", async () => {
    const client = createRatingStore(redisConfig);
    const saved = await client.submitRating({ ...submission, clientFingerprint: "guarded-network" });
    const keys = await redis(["KEYS", "jfp:rating-clients:*"]) as string[];
    await redis(["HSET", keys[0], "client:guarded-network", "vote:" + "0".repeat(64)]);
    const corrupt = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, value: "down", clientFingerprint: "guarded-network" }))
      .rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await client.getRatingSummary(target)).toEqual(saved.summary);
    expect(await client.getUserRating(submission)).toBe("up");
    expect(await redis(["HGETALL", keys[0]])).toEqual(corrupt);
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

  it("removes persisted votes across independent clients, preserves other owners and deletes the last vote atomically", async () => {
    const first = createRatingStore(redisConfig);
    const second = createRatingStore(redisConfig);
    const other = { ...submission, userId: "other-reader", value: "down" as const };
    await first.submitRating(submission);
    await second.submitRating(other);
    clearMemoryStore();
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];

    const removed = await first.removeRating(submission);
    expect(removed.rating).toBeNull();
    expect(removed.summary).toMatchObject({ upvotes: 0, downvotes: 1, total: 1, approvalRate: 0 });
    expect(await second.getUserRating(submission)).toBeNull();
    expect(await second.getUserRating(other)).toBe("down");
    expect(await second.getRatingSummary(target)).toEqual(removed.summary);
    const remaining = await redis(["HGETALL", keys[0]]);
    expect(await second.removeRating(submission)).toEqual(removed);
    expect(await first.removeRating({ ...submission, userId: "stranger" })).toEqual(removed);
    expect(await redis(["HGETALL", keys[0]])).toEqual(remaining);

    const emptied = await second.removeRating(other);
    expect(emptied).toEqual({
      rating: null,
      summary: { ...target, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null },
    });
    expect(await redis(["EXISTS", keys[0]])).toBe(0);
    expect(await first.getRatingSummary(target)).toEqual(emptied.summary);
    expect(await first.removeRating(other)).toEqual(emptied);
    expect(await redis(["EXISTS", keys[0]])).toBe(0);
    const ratedAgain = await second.submitRating(other);
    expect(ratedAgain.summary).toMatchObject({ upvotes: 0, downvotes: 1, total: 1 });
    expect(await first.getUserRating(other)).toBe("down");
  });

  it("serializes duplicate removals and competing rating changes without affecting other voters", async () => {
    const first = createRatingStore(redisConfig);
    const second = createRatingStore(redisConfig);
    await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).submitRating({
      ...target, userId: `reader-${index}`, value: index % 2 ? "down" : "up",
    })));
    await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).removeRating({
      ...target, userId: `reader-${Math.floor(index / 2) * 2}`,
    })));
    expect(await first.getRatingSummary(target)).toMatchObject({ upvotes: 0, downvotes: 20, total: 20 });

    const owner = { ...target, userId: "reader-1" };
    await Promise.all(Array.from({ length: 30 }, (_, index) => index % 3 === 0
      ? first.removeRating(owner)
      : second.submitRating({ ...owner, value: index % 3 === 1 ? "up" : "down" })));
    const value = await first.getUserRating(owner);
    const summary = await second.getRatingSummary(target);
    expect(summary).toMatchObject({
      upvotes: value === "up" ? 1 : 0,
      downvotes: 19 + (value === "down" ? 1 : 0),
      total: 19 + (value === null ? 0 : 1),
    });
    expect(await first.getUserRating({ ...target, userId: "reader-3" })).toBe("down");
    await second.removeRating(owner);
    expect(await first.getRatingSummary(target)).toMatchObject({ upvotes: 0, downvotes: 19, total: 19 });
  });

  it("keeps content types and IDs containing delimiters independent", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating({ contentType: "prompt", contentId: "a:b", userId: "c", value: "up" });
    await client.submitRating({ contentType: "prompt", contentId: "a", userId: "b:c", value: "down" });
    await client.submitRating({ contentType: "bundle", contentId: "a:b", userId: "c", value: "down" });
    expect(await client.getRatingSummary({ contentType: "prompt", contentId: "a:b" })).toMatchObject({ upvotes: 1, downvotes: 0 });
    expect(await client.getUserRating({ contentType: "prompt", contentId: "a", userId: "b:c" })).toBe("down");
    expect(await client.getRatingSummary({ contentType: "bundle", contentId: "a:b" })).toMatchObject({ upvotes: 0, downvotes: 1 });
    await client.removeRating({ contentType: "prompt", contentId: "a:b", userId: "c" });
    expect(await client.getUserRating({ contentType: "prompt", contentId: "a:b", userId: "c" })).toBeNull();
    expect(await client.getUserRating({ contentType: "prompt", contentId: "a", userId: "b:c" })).toBe("down");
    expect(await client.getUserRating({ contentType: "bundle", contentId: "a:b", userId: "c" })).toBe("down");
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
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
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
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
  });

  it("rejects incomplete summary records and incompatible Redis types without writing", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    await redis(["HDEL", keys[0], "lastUpdated"]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, userId: "new-reader" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
    await redis(["SET", keys[0], "incompatible value"]);
    await expect(client.submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["GET", keys[0]])).toBe("incompatible value");
  });

  it("rejects an empty hash retaining summary metadata without mutating it", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    const fields = await redis(["HKEYS", keys[0]]) as string[];
    await redis(["HDEL", keys[0], fields.find((field) => field.startsWith("vote:"))!]);
    await redis(["HSET", keys[0], "upvotes", "0"]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.submitRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
  });

  it("rejects a corrupt lastUpdated timestamp without changing any vote", async () => {
    const client = createRatingStore(redisConfig);
    await client.submitRating(submission);
    const keys = await redis(["KEYS", "jfp:ratings:v1:*"]) as string[];
    await redis(["HSET", keys[0], "lastUpdated", "2026-02-30T00:00:00.000Z"]);
    const before = await redis(["HGETALL", keys[0]]);
    await expect(client.submitRating({ ...submission, userId: "new-reader" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await redis(["HGETALL", keys[0]])).toEqual(before);
  });

  it("preserves durable votes through an outage and never invents local success", async () => {
    const client = createRatingStore(redisConfig);
    const initial = await client.submitRating(submission);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("backend unavailable")));
    await expect(client.getRatingSummary(target)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.getUserRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.submitRating({ ...submission, value: "down" })).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    await expect(client.removeRating(submission)).rejects.toBeInstanceOf(RatingStoreUnavailableError);
    expect(await createRatingStore({}).getRatingSummary(target)).toMatchObject({ total: 0 });
    vi.stubGlobal("fetch", vi.fn(restTransport));
    expect(await createRatingStore(redisConfig).getUserRating(submission)).toBe("up");
    expect(await client.getRatingSummary(target)).toEqual(initial.summary);
  });
});

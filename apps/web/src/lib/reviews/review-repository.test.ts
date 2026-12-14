/** @vitest-environment node */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createReviewRepository, ReviewStoreUnavailableError, ReviewVoteConflictError } from "./review-repository";
import type { SubmitReviewInput } from "./review-store";

const config = { url: "https://reviews-redis.test", token: "test-review-token" };
const target = { contentType: "prompt" as const, contentId: "idea-wizard" };
const submission: SubmitReviewInput = {
  ...target, userId: "owner", rating: "up", content: "A useful review written by its owner.",
};
const clearMemory = () => {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_review_store__;
};

async function exerciseVoteAdmission(first: ReturnType<typeof createReviewRepository>, second: ReturnType<typeof createReviewRepository>) {
  const saved = await first.submitReview(submission);
  const owner = { reviewId: saved.review.id, visitorId: "original-reader", clientFingerprint: "first-browser-network" };
  const initial = await first.voteReview({ ...owner, isHelpful: true });
  expect(initial).not.toBeNull();
  expect(initial!.vote).not.toHaveProperty("clientFingerprint");
  expect(initial!.review).not.toHaveProperty("clientFingerprint");
  const before = { ...initial!.review };
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(second.voteReview({ ...owner, visitorId: `rotated-${attempt}`, isHelpful: false }))
      .rejects.toBeInstanceOf(ReviewVoteConflictError);
  }
  expect(await second.getVote({ ...owner, visitorId: "rotated-0" })).toBeNull();
  expect(await second.getReviewById(owner.reviewId)).toEqual(before);

  const other = { ...owner, visitorId: "other-reader", clientFingerprint: "second-browser-network" };
  await second.voteReview({ ...other, isHelpful: true });
  // Moving into an already represented network cannot lock out a signed owner,
  // and does not abandon the original admission claim for cookie resets to reuse.
  const changed = await first.voteReview({ ...owner, clientFingerprint: other.clientFingerprint, isHelpful: false });
  expect(changed!.vote.createdAt).toBe(initial!.vote.createdAt);
  expect(changed!.review).toMatchObject({ helpfulCount: 1, notHelpfulCount: 1 });
  expect(await second.getReviewSummary(target)).toMatchObject({ averageHelpfulness: 50 });
  await expect(second.voteReview({ ...owner, visitorId: "reset-after-moving", isHelpful: true }))
    .rejects.toBeInstanceOf(ReviewVoteConflictError);

  const another = await first.submitReview({ ...submission, contentId: "another-review" });
  expect(await second.voteReview({ ...owner, reviewId: another.review.id, isHelpful: true })).not.toBeNull();
  // Existing votes without a claim remain mutable, even behind another owner's network.
  await first.voteReview({ reviewId: another.review.id, visitorId: "legacy-reader", isHelpful: true });
  expect((await second.voteReview({ ...owner, reviewId: another.review.id, visitorId: "legacy-reader", isHelpful: false }))!.review)
    .toMatchObject({ helpfulCount: 1, notHelpfulCount: 1 });
  await expect(first.voteReview({ ...owner, reviewId: another.review.id, visitorId: "another-reset", isHelpful: true }))
    .rejects.toBeInstanceOf(ReviewVoteConflictError);

  // Delete and recreation must clear the old votes and their admission claims.
  expect(await first.deleteReview({ reviewId: owner.reviewId, userId: submission.userId })).toBe(true);
  await second.submitReview(submission);
  expect(await first.getVote(owner)).toBeNull();
  expect((await second.voteReview({ ...owner, visitorId: "new-owner", isHelpful: true }))!.review.helpfulCount).toBe(1);
  expect((await first.voteReview({ ...other, visitorId: "new-other", isHelpful: true }))!.review.helpfulCount).toBe(2);

  await first.reportReview({ reviewId: owner.reviewId, reporterId: "moderator" });
  const reported = (await second.listReportedReviews()).reviews[0];
  const decision = { reviewId: reported.id, expectedUpdatedAt: reported.updatedAt, expectedReportedAt: reported.reportInfo.createdAt };
  expect(await first.moderateReview({ ...decision, action: "restore" })).toBe("restored");
  await expect(second.voteReview({ ...owner, visitorId: "reset-after-restoring", isHelpful: true }))
    .rejects.toBeInstanceOf(ReviewVoteConflictError);
  await second.reportReview({ reviewId: owner.reviewId, reporterId: "moderator" });
  const queued = (await first.listReportedReviews()).reviews[0];
  expect(await first.moderateReview({
    reviewId: queued.id, action: "remove", expectedUpdatedAt: queued.updatedAt, expectedReportedAt: queued.reportInfo.createdAt,
  })).toBe("removed");
  await second.submitReview(submission);
  expect((await first.voteReview({ ...owner, visitorId: "after-removal", isHelpful: true }))!.review.helpfulCount).toBe(1);
}

describe("review vote admission in memory", () => {
  beforeEach(clearMemory);

  it("rejects cookie-reset duplicates without using fingerprints as ownership credentials", async () => {
    await exerciseVoteAdmission(createReviewRepository({}), createReviewRepository({}));
  });
});

describe("review repository failure handling", () => {
  beforeEach(clearMemory);
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("refuses production reads and writes without shared storage instead of changing local reviews", async () => {
    const local = createReviewRepository({});
    const saved = await local.submitReview(submission);
    const before = structuredClone(saved.review);
    vi.stubEnv("NODE_ENV", "production");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const production = createReviewRepository({});
    for (const operation of [
      () => production.getReviewById(saved.review.id),
      () => production.getReviewSummary(target),
      () => production.listReviewsForContent(target),
      () => production.submitReview({ ...submission, content: "A review that must never be acknowledged as saved." }),
      () => production.updateReview({ reviewId: saved.review.id, userId: submission.userId, rating: "down" }),
      () => production.deleteReview({ reviewId: saved.review.id, userId: submission.userId }),
      () => production.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true }),
      () => production.reportReview({ reviewId: saved.review.id, reporterId: "reader" }),
    ]) {
      await expect(operation()).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await local.getReviewById(saved.review.id)).toEqual(before);
  });

  it.each([
    { url: config.url }, { token: config.token }, { url: "", token: "" },
    { url: "http://reviews-redis.test", token: config.token },
    { url: "https://user:password@reviews-redis.test", token: config.token },
    { url: "https://reviews-redis.test?token=secret", token: config.token },
  ])("rejects incomplete or unsafe configuration instead of accepting local writes: %j", async (settings) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = createReviewRepository(settings);
    await expect(client.submitReview(submission)).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    await expect(client.listReviewsForContent(target)).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await createReviewRepository({}).listReviewsForContent(target)).total).toBe(0);
  });

  it.each([
    { status: 503, body: "Unavailable" },
    { status: 200, body: "not JSON" },
    { status: 200, body: JSON.stringify({ error: "Redis error" }) },
    { status: 200, body: JSON.stringify({ result: true }) },
    { status: 200, body: JSON.stringify({ result: ["{}", false, 1] }) },
  ])("does not acknowledge failed or malformed mutations: %j", async ({ status, body }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(createReviewRepository(config).submitReview(submission)).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds stalled requests and never retries an ambiguous mutation automatically", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createReviewRepository(config);
    const pending = expect(client.submitReview(submission)).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the local development backend and patch semantics available without Redis settings", async () => {
    const client = createReviewRepository({});
    const saved = await client.submitReview(submission);
    await client.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true });
    await client.updateReview({ reviewId: saved.review.id, userId: "owner", rating: "down" });
    expect(await client.getReviewById(saved.review.id)).toMatchObject({
      content: submission.content, rating: "down", helpfulCount: 1,
    });
    expect(await client.updateReview({ reviewId: saved.review.id, userId: "intruder", content: "Forbidden edit" })).toBeNull();
    expect(await client.deleteReview({ reviewId: saved.review.id, userId: "owner" })).toBe(true);
    expect(await client.updateReview({ reviewId: saved.review.id, userId: "owner", content: "Stale edit" })).toBeNull();
  });
});

// Execute the actual shipped Lua against isolated Redis. Only adapt its REST
// transport; storage operations and concurrent mutations are never simulated.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);

describe.skipIf(!redisServerPath || !redisCliPath)("written reviews with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];

  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [
      ...connectionArgs, "--json", ...args.map(String),
    ], { timeout: 5_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  const pendingReviewsKey = "jfp:{reviews:v1}:reported";
  async function pendingReviewIds(): Promise<string[]> {
    const keys = await redis(["ZRANGE", pendingReviewsKey, 0, -1]) as string[];
    return Promise.all(keys.map(async key => {
      const raw = await redis(["HGET", key, "review"]);
      return (JSON.parse(String(raw)) as { id: string }).id;
    }));
  }

  const restTransport = async (url: unknown, init?: RequestInit) => {
    expect(url).toBe(config.url);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(String(init?.body)) as Array<string | number>;
    // Upstash strict Lua locking also covers dynamically read review records
    // through this declared common hash tag.
    if (body[0] === "EVAL") {
      const keys = body.slice(3, 3 + Number(body[2]));
      expect(keys.every(key => String(key).includes("{reviews:v1}"))).toBe(true);
    }
    try {
      return Response.json({ result: await redis(body) });
    } catch {
      return Response.json({ error: "Redis command failed" });
    }
  };

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-review-redis-test-"));
    const socket = join(directory, "redis.sock");
    let listenArgs = ["--port", "0", "--unixsocket", socket];
    connectionArgs = ["-s", socket];
    if (process.env.JFP_TEST_REDIS_TRANSPORT === "tcp") {
      const probe = createServer();
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => resolve());
      });
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("No loopback port allocated");
      const port = String(address.port);
      await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      listenArgs = ["--bind", "127.0.0.1", "--port", port];
      connectionArgs = ["-h", "127.0.0.1", "-p", port];
    }
    server = spawn(redisServerPath!, [
      ...listenArgs, "--save", "", "--appendonly", "no", "--dir", directory,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Redis did not become ready: " + output)), 5_000);
      server.once("error", error => { clearTimeout(timer); reject(error); });
      server.once("exit", code => { clearTimeout(timer); reject(new Error("Redis exited: " + code + "\n" + output)); });
      server.stderr?.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8_000); });
      server.stdout?.on("data", (data: Buffer) => {
        output = (output + data.toString()).slice(-8_000);
        if (data.toString().includes("Ready to accept connections")) { clearTimeout(timer); resolve(); }
      });
    });
  });

  beforeEach(async () => {
    await redis(["FLUSHDB"]);
    clearMemory();
    vi.stubGlobal("fetch", vi.fn(restTransport));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  afterAll(async () => {
    if (!server?.pid || server.exitCode !== null) return;
    await new Promise<void>(resolve => {
      server.once("exit", () => resolve());
      server.kill("SIGTERM");
    });
  });

  it("persists text, votes, responses and reports across independent clients without process memory", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview({
      ...submission, displayName: "<b>Alice</b>",
      content: "Useful <strong>prompt</strong> & clear examples.",
    });
    clearMemory();
    expect(await second.getUserReview(submission)).toMatchObject({
      content: "Useful prompt & clear examples.", displayName: "Alice",
    });
    await second.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true });
    await first.submitAuthorResponse({ reviewId: saved.review.id, authorId: "prompt-author", content: "Thank you <i>reader</i>." });
    expect(await second.getReviewById(saved.review.id)).toMatchObject({
      helpfulCount: 1, authorResponse: { authorId: "prompt-author", content: "Thank you reader." },
    });
    expect(await first.getVote({ reviewId: saved.review.id, visitorId: "reader" })).toMatchObject({ isHelpful: true });
    expect(await pendingReviewIds()).toEqual([]);
    expect(await second.reportReview({ reviewId: saved.review.id, reporterId: "moderator", reason: "Needs review" })).toBe(true);
    expect(await pendingReviewIds()).toEqual([saved.review.id]);
    expect(await first.listReviewsForContent(target)).toEqual({ reviews: [], total: 0, hasMore: false });
    expect(await second.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 0, recentReviews: 0, averageHelpfulness: 0,
    });
    expect((await first.listReviewsForContent({ ...target, includeReported: true })).reviews[0]).toMatchObject({
      reported: true, reportInfo: { reason: "Needs review" }, helpfulCount: 1,
    });
  });

  it("serializes duplicate submissions and votes without inflating counts", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      (index % 2 ? first : second).submitReview(submission)));
    expect(saved.filter(result => result.isNew)).toHaveLength(1);
    const id = saved[0].review.id;
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      (index % 2 ? first : second).voteReview({ reviewId: id, visitorId: "reader-" + index, isHelpful: true })));
    await Promise.all(Array.from({ length: 8 }, (_, index) =>
      (index % 2 ? first : second).voteReview({ reviewId: id, visitorId: "reader-0", isHelpful: false })));
    expect(await second.getReviewById(id)).toMatchObject({ helpfulCount: 11, notHelpfulCount: 1 });
    expect(await first.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 1, recentReviews: 1, averageHelpfulness: 92,
    });
  });

  it("preserves admission claims, signed ownership and moderation cleanup across workers", async () => {
    await exerciseVoteAdmission(createReviewRepository(config), createReviewRepository(config));
  });

  it("admits only one concurrent helpfulness vote after cookie resets", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) =>
      (index % 2 ? first : second).voteReview({
        reviewId: saved.review.id, visitorId: `rotated-${index}`, isHelpful: true, clientFingerprint: "same-client",
      })
    ));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(result => result.status === "rejected");
    expect(rejected).toHaveLength(19);
    for (const result of rejected) expect(result.reason).toBeInstanceOf(ReviewVoteConflictError);
    clearMemory();
    const restarted = createReviewRepository(config);
    expect(await restarted.getReviewById(saved.review.id)).toMatchObject({ helpfulCount: 1, notHelpfulCount: 0 });
    expect(await restarted.getReviewSummary(target)).toMatchObject({ averageHelpfulness: 100 });
    await expect(restarted.voteReview({ reviewId: saved.review.id, visitorId: "reset-again", isHelpful: false, clientFingerprint: "same-client" }))
      .rejects.toBeInstanceOf(ReviewVoteConflictError);
  });

  it("rejects a corrupt vote admission index before changing votes or aggregates", async () => {
    const client = createReviewRepository(config);
    const saved = await client.submitReview(submission);
    const vote = { reviewId: saved.review.id, visitorId: "reader", isHelpful: true, clientFingerprint: "guarded-client" };
    const initial = await client.voteReview(vote);
    const summary = await client.getReviewSummary(target);
    const keys = await redis(["KEYS", "jfp:{reviews:v1}:review:*:vote-clients"]) as string[];
    expect(keys).toHaveLength(1);
    await redis(["HSET", keys[0], "client:guarded-client", "vote:" + "0".repeat(64)]);
    const corrupt = await redis(["HGETALL", keys[0]]);
    await expect(client.voteReview({ ...vote, isHelpful: false })).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    await expect(client.voteReview({ ...vote, visitorId: "new-cookie" })).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(await client.getReviewById(saved.review.id)).toEqual(initial!.review);
    expect(await client.getVote(vote)).toMatchObject({ isHelpful: true });
    expect(await client.getReviewSummary(target)).toEqual(summary);
    expect(await redis(["HGETALL", keys[0]])).toEqual(corrupt);
  });

  it("preserves concurrent disjoint edits even when both callers read the old review first", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    let updatesWaiting = 0;
    let release!: () => void;
    const bothReady = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as Array<string | number>;
      if (args[0] === "EVAL" && args[args.length - 3] === "update") {
        updatesWaiting++;
        if (updatesWaiting === 2) release();
        await bothReady;
      }
      return restTransport(url, init);
    }));
    await Promise.all([
      first.updateReview({ reviewId: saved.review.id, userId: "owner", content: "The edited review text." }),
      second.updateReview({ reviewId: saved.review.id, userId: "owner", rating: "down" }),
    ]);
    expect(updatesWaiting).toBe(2);
    expect(await first.getReviewById(saved.review.id)).toMatchObject({
      content: "The edited review text.", rating: "down", createdAt: saved.review.createdAt,
    });
  });

  it("preserves votes and responses during edits, and never clears a concurrent report", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    await Promise.all([
      first.updateReview({ reviewId: saved.review.id, userId: "owner", content: "Content edited during voting." }),
      second.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true }),
      second.submitAuthorResponse({ reviewId: saved.review.id, authorId: "prompt-author", content: "An author response." }),
    ]);
    await Promise.all([
      first.updateReview({ reviewId: saved.review.id, userId: "owner", rating: "down" }),
      second.reportReview({ reviewId: saved.review.id, reporterId: "moderator" }),
    ]);
    expect(await first.getReviewById(saved.review.id)).toMatchObject({
      content: "Content edited during voting.", rating: "down", helpfulCount: 1,
      reported: true, authorResponse: { content: "An author response." },
    });
    expect((await second.getReviewSummary(target)).totalReviews).toBe(0);
    expect(await pendingReviewIds()).toEqual([saved.review.id]);
  });

  it("does not resurrect a review deleted after a stale edit reads it", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    let announceReady!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { announceReady = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as Array<string | number>;
      if (args[0] === "EVAL" && args[args.length - 3] === "update") {
        announceReady();
        await gate;
      }
      return restTransport(url, init);
    }));
    const staleEdit = first.updateReview({ reviewId: saved.review.id, userId: "owner", content: "An edit arriving after deletion." });
    await ready;
    expect(await second.deleteReview({ reviewId: saved.review.id, userId: "owner" })).toBe(true);
    release();
    expect(await staleEdit).toBeNull();
    expect(await first.getReviewById(saved.review.id)).toBeNull();
    expect((await second.listReviewsForContent(target)).total).toBe(0);
  });

  it.each(["report", "delete"] as const)("does not apply a stale vote after %s wins the race", async (operation) => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    await first.voteReview({ reviewId: saved.review.id, visitorId: "earlier-reader", isHelpful: true });
    let announceReady!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { announceReady = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as Array<string | number>;
      if (args[0] === "EVAL" && args[args.length - 3] === "vote") {
        announceReady();
        await gate;
      }
      return restTransport(url, init);
    }));
    const staleVote = first.voteReview({ reviewId: saved.review.id, visitorId: "late-reader", isHelpful: true });
    await ready;
    const changed = operation === "report"
      ? await second.reportReview({ reviewId: saved.review.id, reporterId: "moderator" })
      : await second.deleteReview({ reviewId: saved.review.id, userId: "owner" });
    release();
    expect(changed).toBe(true);
    expect(await staleVote).toBeNull();
    expect(await first.getVote({ reviewId: saved.review.id, visitorId: "late-reader" })).toBeNull();
    expect(await first.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 0, recentReviews: 0, averageHelpfulness: 0,
    });
    expect(await pendingReviewIds()).toEqual(operation === "report" ? [saved.review.id] : []);
    if (operation === "report") {
      expect(await first.getReviewById(saved.review.id)).toMatchObject({ reported: true, helpfulCount: 1 });
    } else {
      expect(await first.getReviewById(saved.review.id)).toBeNull();
      expect(await first.getVote({ reviewId: saved.review.id, visitorId: "earlier-reader" })).toBeNull();
    }
  });

  it("enforces ownership and clears votes, responses and indexes on deletion", async () => {
    const client = createReviewRepository(config);
    const saved = await client.submitReview(submission);
    await client.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true });
    await client.submitAuthorResponse({ reviewId: saved.review.id, authorId: "author", content: "A response." });
    expect(await client.updateReview({ reviewId: saved.review.id, userId: "intruder", rating: "down" })).toBeNull();
    expect(await client.deleteReview({ reviewId: saved.review.id, userId: "intruder" })).toBe(false);
    expect(await client.deleteAuthorResponse({ reviewId: saved.review.id, authorId: "intruder" })).toBe(false);
    expect(await client.reportReview({ reviewId: saved.review.id, reporterId: "reporter" })).toBe(true);
    expect(await pendingReviewIds()).toEqual([saved.review.id]);
    expect(await client.deleteReview({ reviewId: saved.review.id, userId: "owner" })).toBe(true);
    expect(await pendingReviewIds()).toEqual([]);
    expect(await client.getVote({ reviewId: saved.review.id, visitorId: "reader" })).toBeNull();
    const recreated = await client.submitReview(submission);
    expect(recreated.review).toMatchObject({ helpfulCount: 0, notHelpfulCount: 0, authorResponse: null, reported: false });
    expect(recreated.summary.totalReviews).toBe(1);
    expect(await pendingReviewIds()).toEqual([]);
  });

  it("paginates, ranks, filters reported reviews and counts recent reviews from shared indexes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const client = createReviewRepository(config);
    const oldest = await client.submitReview(submission);
    vi.setSystemTime(new Date("2026-02-10T00:00:00.000Z"));
    const middle = await client.submitReview({ ...submission, userId: "second" });
    vi.setSystemTime(new Date("2026-02-11T00:00:00.000Z"));
    const newest = await client.submitReview({ ...submission, userId: "third" });
    await client.voteReview({ reviewId: middle.review.id, visitorId: "reader", isHelpful: true });
    expect((await client.listReviewsForContent({ ...target, limit: 1 })).reviews.map(r => r.id)).toEqual([newest.review.id]);
    expect(await client.listReviewsForContent({ ...target, limit: 0 })).toEqual({ reviews: [], total: 3, hasMore: true });
    expect((await client.listReviewsForContent({ ...target, limit: 1, offset: 1 })).reviews.map(r => r.id)).toEqual([middle.review.id]);
    expect((await client.listReviewsForContent({ ...target, sortBy: "oldest" })).reviews.map(r => r.id)).toEqual([
      oldest.review.id, middle.review.id, newest.review.id,
    ]);
    expect((await client.listReviewsForContent({ ...target, sortBy: "most-helpful" })).reviews.map(r => r.id)).toEqual([
      middle.review.id, newest.review.id, oldest.review.id,
    ]);
    expect(await client.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 3, recentReviews: 2, averageHelpfulness: 100,
    });
    await client.reportReview({ reviewId: middle.review.id, reporterId: "moderator" });
    expect((await client.listReviewsForContent({ ...target, sortBy: "most-helpful" })).reviews.map(r => r.id)).toEqual([
      newest.review.id, oldest.review.id,
    ]);
    expect((await client.listReviewsForContent({ ...target, sortBy: "most-helpful", includeReported: true })).reviews[0].id).toBe(middle.review.id);
    expect(await client.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 2, recentReviews: 1, averageHelpfulness: 0,
    });
    vi.setSystemTime(new Date("2026-02-12T00:00:00.000Z"));
    await client.reportReview({ reviewId: oldest.review.id, reporterId: "moderator" });
    expect(await pendingReviewIds()).toEqual([middle.review.id, oldest.review.id]);
    const queueBeforeEdit = await redis(["ZRANGE", pendingReviewsKey, 0, -1, "WITHSCORES"]);
    vi.setSystemTime(new Date("2026-02-13T00:00:00.000Z"));
    await client.updateReview({ reviewId: middle.review.id, userId: "second", content: "Edited while awaiting moderation." });
    expect(await redis(["ZRANGE", pendingReviewsKey, 0, -1, "WITHSCORES"])).toEqual(queueBeforeEdit);
  });

  it("reads a bounded global moderation queue across content types and clients", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const prompt = await first.submitReview(submission);
    const bundle = await second.submitReview({ ...submission, contentType: "bundle", contentId: "starter" });
    const workflow = await first.submitReview({ ...submission, contentType: "workflow", contentId: "review-code" });
    await second.submitReview({ ...submission, userId: "unreported" });
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    await second.reportReview({ reviewId: bundle.review.id, reporterId: "reader", reason: "Bundle review concern" });
    vi.setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
    await first.reportReview({ reviewId: prompt.review.id, reporterId: "reader" });
    vi.setSystemTime(new Date("2026-01-04T00:00:00.000Z"));
    await second.reportReview({ reviewId: workflow.review.id, reporterId: "reader" });
    clearMemory();
    const page = await first.listReportedReviews({ limit: 1 });
    expect(page.total).toBe(3);
    expect(page.hasMore).toBe(true);
    expect(page.reviews.map(review => review.id)).toEqual([bundle.review.id]);
    expect(page.reviews[0].reportInfo.reason).toBe("Bundle review concern");
    expect((await second.listReportedReviews({ limit: 1, offset: 1 })).reviews.map(review => review.id))
      .toEqual([prompt.review.id]);
    expect(await first.listReportedReviews({ limit: 0 })).toEqual({ reviews: [], total: 3, hasMore: true });
    expect(await second.listReportedReviews({ offset: 3 })).toEqual({ reviews: [], total: 3, hasMore: false });
  });

  it("restores visibility, original age, rankings, votes and responses, then removes all review state", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const old = await first.submitReview(submission);
    await first.voteReview({ reviewId: old.review.id, visitorId: "helpful-1", isHelpful: true });
    await first.voteReview({ reviewId: old.review.id, visitorId: "helpful-2", isHelpful: true });
    await first.voteReview({ reviewId: old.review.id, visitorId: "unhelpful", isHelpful: false });
    await first.submitAuthorResponse({ reviewId: old.review.id, authorId: "author", content: "Thanks for the feedback." });
    vi.setSystemTime(new Date("2026-02-10T00:00:00.000Z"));
    const recent = await second.submitReview({ ...submission, userId: "recent-owner" });
    await second.voteReview({ reviewId: recent.review.id, visitorId: "reader", isHelpful: true });
    await first.reportReview({ reviewId: old.review.id, reporterId: "reporter" });
    const queued = (await second.listReportedReviews()).reviews[0];
    const decision = {
      reviewId: queued.id, action: "restore" as const,
      expectedUpdatedAt: queued.updatedAt, expectedReportedAt: queued.reportInfo.createdAt,
    };
    expect(await second.moderateReview(decision)).toBe("restored");
    expect(await first.getReviewById(old.review.id)).toMatchObject({
      reported: false, reportInfo: null, content: submission.content,
      helpfulCount: 2, notHelpfulCount: 1,
      authorResponse: { content: "Thanks for the feedback." },
    });
    expect(await first.getVote({ reviewId: old.review.id, visitorId: "helpful-1" })).toMatchObject({ isHelpful: true });
    expect((await first.listReviewsForContent({ ...target, sortBy: "most-helpful" })).reviews.map(review => review.id))
      .toEqual([old.review.id, recent.review.id]);
    expect((await second.listReviewsForContent(target)).reviews.map(review => review.id))
      .toEqual([recent.review.id, old.review.id]);
    expect(await first.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 2, recentReviews: 1, averageHelpfulness: 75,
    });
    expect(await second.listReportedReviews()).toEqual({ reviews: [], total: 0, hasMore: false });
    expect(await second.moderateReview(decision)).toBe("conflict");
    expect((await first.getReviewSummary(target)).averageHelpfulness).toBe(75);

    await first.reportReview({ reviewId: old.review.id, reporterId: "another-reporter" });
    const reportedAgain = (await second.listReportedReviews()).reviews[0];
    expect(await second.moderateReview({
      reviewId: reportedAgain.id, action: "remove", expectedUpdatedAt: reportedAgain.updatedAt,
      expectedReportedAt: reportedAgain.reportInfo.createdAt,
    })).toBe("removed");
    expect(await first.getReviewById(old.review.id)).toBeNull();
    expect(await first.getVote({ reviewId: old.review.id, visitorId: "helpful-1" })).toBeNull();
    expect((await second.listReportedReviews()).total).toBe(0);
    expect(await first.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 1, recentReviews: 1, averageHelpfulness: 100,
    });
  });

  it.each(["edit", "delete"] as const)("rejects a stale restore when an owner %s wins after its read", async (operation) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    await first.reportReview({ reviewId: saved.review.id, reporterId: "reporter" });
    const queued = (await first.listReportedReviews()).reviews[0];
    let announceReady!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { announceReady = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as Array<string | number>;
      if (args[0] === "EVAL" && args[args.length - 3] === "moderate") {
        announceReady();
        await gate;
      }
      return restTransport(url, init);
    }));
    const pending = first.moderateReview({
      reviewId: queued.id, action: "restore", expectedUpdatedAt: queued.updatedAt,
      expectedReportedAt: queued.reportInfo.createdAt,
    });
    await ready;
    if (operation === "edit") {
      await second.updateReview({ reviewId: queued.id, userId: "owner", content: "Changed after the moderator loaded the queue." });
    } else {
      await second.deleteReview({ reviewId: queued.id, userId: "owner" });
    }
    release();
    expect(await pending).toBe("conflict");
    expect((await second.listReviewsForContent(target)).total).toBe(0);
    if (operation === "edit") {
      const current = await second.getReviewById(queued.id);
      expect(current).toMatchObject({ reported: true, content: "Changed after the moderator loaded the queue." });
      expect(current!.updatedAt > queued.updatedAt).toBe(true);
      expect((await second.listReportedReviews()).total).toBe(1);
    } else {
      expect(await second.getReviewById(queued.id)).toBeNull();
      expect((await second.listReportedReviews()).total).toBe(0);
    }
  });

  it("cannot remove a new report using a stale decision after another operator restored the review", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    await first.reportReview({ reviewId: saved.review.id, reporterId: "first-reporter" });
    const queued = (await first.listReportedReviews()).reviews[0];
    const decision = {
      reviewId: queued.id, expectedUpdatedAt: queued.updatedAt,
      expectedReportedAt: queued.reportInfo.createdAt,
    };
    let announceReady!: () => void;
    let release!: () => void;
    let holdFirst = true;
    const ready = new Promise<void>(resolve => { announceReady = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as Array<string | number>;
      if (holdFirst && args[0] === "EVAL" && args[args.length - 3] === "moderate") {
        holdFirst = false;
        announceReady();
        await gate;
      }
      return restTransport(url, init);
    }));
    const staleRemoval = first.moderateReview({ ...decision, action: "remove" });
    await ready;
    expect(await second.moderateReview({ ...decision, action: "restore" })).toBe("restored");
    await second.reportReview({ reviewId: queued.id, reporterId: "second-reporter", reason: "A new report" });
    release();
    expect(await staleRemoval).toBe("conflict");
    const current = (await second.listReportedReviews()).reviews[0];
    expect(current.reportInfo.reason).toBe("A new report");
    expect(current.reportInfo.createdAt > queued.reportInfo.createdAt).toBe(true);
  });

  it("allows only one concurrent restore or remove decision for the same queued review", async () => {
    const first = createReviewRepository(config);
    const second = createReviewRepository(config);
    const saved = await first.submitReview(submission);
    await first.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true });
    await first.reportReview({ reviewId: saved.review.id, reporterId: "reporter" });
    const queued = (await first.listReportedReviews()).reviews[0];
    const decision = { reviewId: queued.id, expectedUpdatedAt: queued.updatedAt, expectedReportedAt: queued.reportInfo.createdAt };
    let waiting = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as Array<string | number>;
      if (args[0] === "EVAL" && args[args.length - 3] === "moderate") {
        if (++waiting === 2) release();
        await gate;
      }
      return restTransport(url, init);
    }));
    const results = await Promise.all([
      first.moderateReview({ ...decision, action: "restore" }),
      second.moderateReview({ ...decision, action: "remove" }),
    ]);
    expect(results.filter(result => result === "conflict")).toHaveLength(1);
    expect((await first.listReportedReviews()).total).toBe(0);
    const restored = results.includes("restored");
    expect((await first.getReviewSummary(target)).totalReviews).toBe(restored ? 1 : 0);
    expect(await first.getReviewById(queued.id)).toEqual(restored ? expect.objectContaining({ reported: false, helpfulCount: 1 }) : null);
  });

  it.each([
    ["2026-01-31T23:59:59.999Z", "2026-02-01T00:00:00.000Z"],
    ["2028-02-28T23:59:59.999Z", "2028-02-29T00:00:00.000Z"],
    ["2028-02-29T23:59:59.999Z", "2028-03-01T00:00:00.000Z"],
    ["2100-02-28T23:59:59.999Z", "2100-03-01T00:00:00.000Z"],
    ["2000-02-28T23:59:59.999Z", "2000-02-29T00:00:00.000Z"],
    ["2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z"],
  ])("advances stale-action timestamps across calendar rollover %s", async (start, next) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start));
    const client = createReviewRepository(config);
    const saved = await client.submitReview(submission);
    await client.reportReview({ reviewId: saved.review.id, reporterId: "reporter" });
    const queued = (await client.listReportedReviews()).reviews[0];
    expect(queued.updatedAt).toBe(next);
    expect(queued.reportInfo.createdAt).toBe(next);
    const decision = { reviewId: queued.id, expectedUpdatedAt: queued.updatedAt, expectedReportedAt: queued.reportInfo.createdAt };
    expect(await client.moderateReview({ ...decision, action: "restore" })).toBe("restored");
    expect(Date.parse((await client.getReviewById(queued.id))!.updatedAt)).toBe(Date.parse(next) + 1);
    await client.reportReview({ reviewId: queued.id, reporterId: "new-reporter" });
    expect(await client.moderateReview({ ...decision, action: "remove" })).toBe("conflict");
    expect((await client.listReportedReviews()).total).toBe(1);
  });

  it("rejects restoration with a missing ordering index before changing visibility or counters", async () => {
    const client = createReviewRepository(config);
    const saved = await client.submitReview(submission);
    await client.reportReview({ reviewId: saved.review.id, reporterId: "reporter" });
    const queued = (await client.listReportedReviews()).reviews[0];
    const call = vi.mocked(fetch).mock.calls.find(([, init]) => JSON.parse(String(init?.body))[2] === 9)!;
    const keys = (JSON.parse(String(call[1]?.body)) as Array<string | number>).slice(3, 12);
    await redis(["ZREM", keys[1], keys[0]]);
    const before = await redis(["HGET", keys[0], "review"]);
    await expect(client.moderateReview({
      reviewId: queued.id, action: "restore", expectedUpdatedAt: queued.updatedAt,
      expectedReportedAt: queued.reportInfo.createdAt,
    })).rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(await redis(["HGET", keys[0], "review"])).toBe(before);
    expect((await client.listReportedReviews()).total).toBe(1);
    expect(await client.getReviewSummary(target)).toEqual({
      ...target, totalReviews: 0, recentReviews: 0, averageHelpfulness: 0,
    });
  });

  it("validates Redis key types and counters before changing a review", async () => {
    const client = createReviewRepository(config);
    const saved = await client.submitReview(submission);
    const call = vi.mocked(fetch).mock.calls.find(([, init]) => {
      const args = JSON.parse(String(init?.body));
      return args[0] === "EVAL" && args[2] === 9;
    })!;
    const keys = (JSON.parse(String(call[1]?.body)) as Array<string | number>).slice(3, 12);
    expect(keys[7]).toBe(pendingReviewsKey);
    const originalRecord = await redis(["HGET", keys[0], "review"]);
    await redis(["HSET", keys[6], "helpful", "-1"]);
    await expect(client.updateReview({ reviewId: saved.review.id, userId: "owner", content: "Should never be stored." }))
      .rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(await redis(["HGET", keys[0], "review"])).toBe(originalRecord);
    await redis(["HSET", keys[6], "helpful", "0"]);
    await redis(["SET", pendingReviewsKey, "wrong Redis type"]);
    await expect(client.reportReview({ reviewId: saved.review.id, reporterId: "moderator" }))
      .rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(await redis(["HGET", keys[0], "review"])).toBe(originalRecord);
    expect((await client.listReviewsForContent(target)).total).toBe(1);
    await redis(["DEL", pendingReviewsKey]);
    await redis(["DEL", keys[3]]);
    await redis(["SET", keys[3], "wrong Redis type"]);
    await expect(client.deleteReview({ reviewId: saved.review.id, userId: "owner" }))
      .rejects.toBeInstanceOf(ReviewStoreUnavailableError);
    expect(await redis(["HGET", keys[0], "review"])).toBe(originalRecord);
  });
});

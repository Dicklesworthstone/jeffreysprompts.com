import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { createRateLimiter, checkMultipleLimits } from "./rate-limiter";
import { NextRequest } from "next/server";
import { getAnonymousVoteFingerprint } from "./index";

describe("anonymous vote admission fingerprint", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("shares the trusted-network and bounded-browser policy independently of cookies and spoofable headers", () => {
    vi.stubEnv("NODE_ENV", "production");
    const request = (headers: Record<string, string> = {}) => new NextRequest("https://jeffreysprompts.com/api/ratings", {
      headers: { "x-vercel-forwarded-for": "198.51.100.8", "user-agent": "Browser/1", ...headers },
    });
    const original = getAnonymousVoteFingerprint(request());
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(getAnonymousVoteFingerprint(request({ "x-forwarded-for": "203.0.113.9", cookie: "jfp_uid=rotated" }))).toBe(original);
    expect(getAnonymousVoteFingerprint(request({ "x-vercel-forwarded-for": "198.51.100.9" }))).not.toBe(original);
    expect(getAnonymousVoteFingerprint(request({ "user-agent": "Browser/2" }))).not.toBe(original);
    expect(getAnonymousVoteFingerprint(request({ "user-agent": "x".repeat(256) + "first" })))
      .toBe(getAnonymousVoteFingerprint(request({ "user-agent": "x".repeat(256) + "second" })));
  });
});

describe("rate-limiter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("createRateLimiter", () => {
    it("allows requests within the limit", async () => {
      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 3,
      });

      const r1 = await limiter.check("ip-1");
      expect(r1.allowed).toBe(true);
      expect(r1.remaining).toBe(2);

      const r2 = await limiter.check("ip-1");
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(1);

      const r3 = await limiter.check("ip-1");
      expect(r3.allowed).toBe(true);
      expect(r3.remaining).toBe(0);
    });

    it("denies requests exceeding the limit", async () => {
      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 2,
      });

      await limiter.check("ip-1");
      await limiter.check("ip-1");
      const r3 = await limiter.check("ip-1");

      expect(r3.allowed).toBe(false);
      expect(r3.remaining).toBe(0);
      expect(r3.retryAfterSeconds).toBeGreaterThan(0);
    });

    it("tracks different keys independently", async () => {
      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
      });

      const r1 = await limiter.check("ip-1");
      expect(r1.allowed).toBe(true);

      const r2 = await limiter.check("ip-2");
      expect(r2.allowed).toBe(true);

      const r3 = await limiter.check("ip-1");
      expect(r3.allowed).toBe(false);
    });

    it("resets after the window expires", async () => {
      const limiter = createRateLimiter({
        windowMs: 10_000,
        maxRequests: 1,
      });

      const r1 = await limiter.check("ip-1");
      expect(r1.allowed).toBe(true);

      const r2 = await limiter.check("ip-1");
      expect(r2.allowed).toBe(false);

      // Advance past the window
      vi.advanceTimersByTime(11_000);

      const r3 = await limiter.check("ip-1");
      expect(r3.allowed).toBe(true);
    });

    it("provides accurate retryAfterSeconds", async () => {
      const limiter = createRateLimiter({
        windowMs: 30_000,
        maxRequests: 1,
      });

      await limiter.check("ip-1");
      const denied = await limiter.check("ip-1");

      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(denied.retryAfterSeconds).toBeLessThanOrEqual(30);
    });

    it("preserves exhausted quotas when unrelated keys fill capacity", async () => {
      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 1,
        maxBuckets: 2,
      });

      await limiter.check("ip-1");
      await limiter.check("ip-2");

      for (let i = 0; i < 100; i++) {
        const limited = await limiter.check(`unrelated-${i}`);
        expect(limited.allowed).toBe(false);
        expect(limited.remaining).toBe(0);
        expect(limited.retryAfterSeconds).toBe(60);
      }

      const ip1 = await limiter.check("ip-1");
      expect(ip1.allowed).toBe(false);
      expect(ip1.remaining).toBe(0);
      expect((await limiter.check("ip-2")).allowed).toBe(false);
    });

    it("reuses expired buckets to admit new clients", async () => {
      const limiter = createRateLimiter({
        windowMs: 1_000,
        maxRequests: 2,
        maxBuckets: 2,
      });

      await limiter.check("ip-1");
      await limiter.check("ip-2");
      vi.advanceTimersByTime(1_100);

      // At capacity, but both existing buckets are expired and should be cleared first.
      await limiter.check("ip-3");
      const ip1 = await limiter.check("ip-1");
      expect(ip1.allowed).toBe(true);
      expect(ip1.remaining).toBe(1);
    });

    it("keeps remaining allowances available to known clients at capacity", async () => {
      const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2, maxBuckets: 1 });
      await limiter.check("known");
      expect((await limiter.check("new")).allowed).toBe(false);
      expect(await limiter.peek("known")).toMatchObject({ allowed: true, remaining: 1 });
      expect(await limiter.check("known")).toMatchObject({ allowed: true, remaining: 0 });
      expect((await limiter.check("known")).allowed).toBe(false);
    });

    it("admits new clients at the earliest expiry without resetting later quotas", async () => {
      const limiter = createRateLimiter({ windowMs: 10_000, maxRequests: 1, maxBuckets: 2 });
      await limiter.check("first");
      vi.advanceTimersByTime(4_000);
      await limiter.check("second");
      expect((await limiter.peek("new")).retryAfterSeconds).toBe(6);
      vi.advanceTimersByTime(6_000);
      expect((await limiter.check("new")).allowed).toBe(true);
      expect((await limiter.check("second")).allowed).toBe(false);
      expect((await limiter.peek("another")).retryAfterSeconds).toBe(4);
      vi.advanceTimersByTime(4_000);
      expect((await limiter.check("another")).allowed).toBe(true);
      expect((await limiter.check("new")).allowed).toBe(false);
    });

    it("renews an expired known key in place at capacity", async () => {
      const limiter = createRateLimiter({ windowMs: 1_000, maxRequests: 1, maxBuckets: 1 });
      await limiter.check("known");
      vi.advanceTimersByTime(1_000);
      expect((await limiter.check("known")).allowed).toBe(true);
      expect((await limiter.check("other")).allowed).toBe(false);
      expect((await limiter.check("known")).allowed).toBe(false);
    });
  });

  describe("peek", () => {
    it("does not increment the counter", async () => {
      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 2,
      });

      await limiter.check("ip-1"); // count = 1

      const peek1 = await limiter.peek("ip-1");
      expect(peek1.remaining).toBe(1);

      const peek2 = await limiter.peek("ip-1");
      expect(peek2.remaining).toBe(1); // Still 1, not decremented

      const r = await limiter.check("ip-1"); // count = 2
      expect(r.remaining).toBe(0);
    });

    it("returns full allowance for unknown keys", async () => {
      const limiter = createRateLimiter({
        windowMs: 60_000,
        maxRequests: 5,
      });

      const result = await limiter.peek("unknown-ip");
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(5);
    });

    it("reports capacity denial without consuming a slot that becomes available", async () => {
      const limiter = createRateLimiter({ windowMs: 5_000, maxRequests: 1, maxBuckets: 1 });
      await limiter.check("known");
      expect(await limiter.peek("unknown")).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 5 });
      vi.advanceTimersByTime(5_000);
      expect((await limiter.peek("unknown")).allowed).toBe(true);
      expect((await limiter.check("another")).allowed).toBe(true);
      expect((await limiter.check("unknown")).allowed).toBe(false);
    });
  });

  describe("checkMultipleLimits", () => {
    it("returns allowed when all limiters allow", async () => {
      const limiter1 = createRateLimiter({ windowMs: 60_000, maxRequests: 10 });
      const limiter2 = createRateLimiter({ windowMs: 60_000, maxRequests: 10 });

      const result = await checkMultipleLimits([
        { limiter: limiter1, key: "ip-1" },
        { limiter: limiter2, key: "email-1" },
      ]);

      expect(result.allowed).toBe(true);
    });

    it("returns denied if any limiter denies", async () => {
      const strict = createRateLimiter({ windowMs: 60_000, maxRequests: 1 });
      const lenient = createRateLimiter({ windowMs: 60_000, maxRequests: 100 });

      // Exhaust the strict limiter
      await strict.check("ip-1");

      const result = await checkMultipleLimits([
        { limiter: strict, key: "ip-1" },
        { limiter: lenient, key: "email-1" },
      ]);

      expect(result.allowed).toBe(false);
    });

    it("returns allowed for empty checks array", async () => {
      const result = await checkMultipleLimits([]);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(Infinity);
    });

    it("returns the most restrictive remaining when all allow", async () => {
      const small = createRateLimiter({ windowMs: 60_000, maxRequests: 3 });
      const large = createRateLimiter({ windowMs: 60_000, maxRequests: 100 });

      const result = await checkMultipleLimits([
        { limiter: small, key: "ip-1" },
        { limiter: large, key: "email-1" },
      ]);

      expect(result.remaining).toBe(2); // small has 2 remaining (3 - 1)
    });
  });

  describe("Redis shared quotas", () => {
    const config = { name: "test-quota", windowMs: 60_000, maxRequests: 2 };

    function configureRedis() {
      vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://quota.example.test/");
      vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
    }

    function redisResponse(result: unknown): Response {
      return new Response(JSON.stringify({ result }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    it("uses atomic authenticated requests with stable, private keys across instances", async () => {
      configureRedis();
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
        redisResponse([1, 60_000])
      );
      vi.stubGlobal("fetch", fetchMock);

      await createRateLimiter(config).check("ip:203.0.113.42");
      await createRateLimiter(config).check("ip:203.0.113.42");
      await createRateLimiter({ ...config, name: "other-quota" }).check("ip:203.0.113.42");
      await createRateLimiter(config).check("ip:203.0.113.43");

      const commands = fetchMock.mock.calls.map(([, init]) =>
        JSON.parse(String(init?.body)) as unknown[]
      );
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://quota.example.test");
      expect(init).toMatchObject({
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json",
        },
        cache: "no-store",
        redirect: "error",
      });
      expect(commands[0]).toEqual([
        "EVAL",
        expect.any(String),
        1,
        expect.stringMatching(/^jfp:rate-limit:v1:[a-f0-9]{64}$/),
        60_000,
        "1",
      ]);
      expect(String(init?.body)).not.toContain("203.0.113.42");
      expect(commands[1][3]).toBe(commands[0][3]);
      expect(commands[2][3]).not.toBe(commands[0][3]);
      expect(commands[3][3]).not.toBe(commands[0][3]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("uses the shared count and Redis TTL for allowance and retry timing", async () => {
      configureRedis();
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(redisResponse([2, 3_501]))
        .mockResolvedValueOnce(redisResponse([3, 3_500]));
      vi.stubGlobal("fetch", fetchMock);

      const first = await createRateLimiter(config).check("client");
      const second = await createRateLimiter(config).check("client");

      expect(first).toEqual({
        allowed: true,
        remaining: 0,
        resetAt: Date.now() + 3_501,
        retryAfterSeconds: 4,
      });
      expect(second).toEqual({
        allowed: false,
        remaining: 0,
        resetAt: Date.now() + 3_500,
        retryAfterSeconds: 4,
      });
    });

    it("peeks without incrementing and recognizes an absent Redis key", async () => {
      configureRedis();
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(redisResponse([1, 1_500]))
        .mockResolvedValueOnce(redisResponse([0, -2]));
      vi.stubGlobal("fetch", fetchMock);
      const limiter = createRateLimiter(config);

      expect(await limiter.peek("existing")).toMatchObject({
        allowed: true, remaining: 1, retryAfterSeconds: 2,
      });
      expect(await limiter.peek("missing")).toMatchObject({
        allowed: true, remaining: 2, retryAfterSeconds: 0,
      });
      for (const [, init] of fetchMock.mock.calls) {
        expect(JSON.parse(String(init?.body)).at(-1)).toBe("0");
      }
    });

    it.each([
      null,
      [],
      { error: "ERR backend failure", result: [1, 60_000] },
      { result: "not an array" },
      { result: [1] },
      { result: ["1", 60_000] },
      { result: [1, "60000"] },
      { result: [0, 60_000] },
      { result: [1.5, 60_000] },
      { result: [Number.MAX_SAFE_INTEGER + 1, 60_000] },
      { result: [1, -1] },
      { result: [1, -2] },
      { result: [1, 60_001] },
    ].map((payload) => [payload] as const))("denies malformed or inconsistent backend responses: %j", async (payload) => {
      configureRedis();
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify(payload))
      ));
      expect(await createRateLimiter(config).check("client")).toMatchObject({
        allowed: false, remaining: 0, retryAfterSeconds: 5, backendUnavailable: true,
      });
    });

    it("denies backend failures without resetting the quota through a local fallback", async () => {
      configureRedis();
      const fetchMock = vi.fn<typeof fetch>()
        .mockRejectedValueOnce(new Error("network unavailable"))
        .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
        .mockResolvedValueOnce(new Response("invalid JSON"))
        .mockResolvedValueOnce(redisResponse([3, 30_000]))
        .mockResolvedValueOnce(redisResponse([1, 60_000]));
      vi.stubGlobal("fetch", fetchMock);
      const limiter = createRateLimiter(config);

      for (let attempt = 0; attempt < 4; attempt++) {
        expect((await limiter.check("client")).allowed).toBe(false);
      }
      // Recovery is driven by the shared backend's new window.
      expect((await limiter.check("client")).allowed).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("aborts slow backend requests and denies them within a bounded time", async () => {
      configureRedis();
      const signals: AbortSignal[] = [];
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_url, init) => {
        const signal = init?.signal;
        if (signal) signals.push(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }));

      const pending = createRateLimiter(config).check("client");
      await vi.advanceTimersByTimeAsync(2_000);

      expect(await pending).toMatchObject({ allowed: false, remaining: 0, backendUnavailable: true });
      expect(signals[0].aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      ["https://quota.example.test", undefined],
      [undefined, "test-token"],
      ["", ""],
      ["not a URL", "test-token"],
      ["http://quota.example.test", "test-token"],
      ["https://user:password@quota.example.test", "test-token"],
    ])("fails closed for incomplete or unsafe configuration", async (url, token) => {
      vi.stubEnv("UPSTASH_REDIS_REST_URL", url);
      vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", token);
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      const limiter = createRateLimiter(config);

      expect((await limiter.check("client")).allowed).toBe(false);
      expect((await limiter.peek("client")).allowed).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("retains local behavior when neither Redis setting is configured", async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      const limiter = createRateLimiter(config);

      expect((await limiter.check("client")).allowed).toBe(true);
      expect((await limiter.check("client")).allowed).toBe(true);
      expect((await limiter.check("client")).allowed).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("starts a new local window at the exact expiry boundary", async () => {
    const limiter = createRateLimiter({ windowMs: 1_000, maxRequests: 1 });
    await limiter.check("client");
    vi.advanceTimersByTime(1_000);

    expect((await limiter.peek("client")).remaining).toBe(1);
    expect((await limiter.check("client")).allowed).toBe(true);
  });

});

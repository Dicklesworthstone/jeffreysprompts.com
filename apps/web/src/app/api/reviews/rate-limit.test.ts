/** @vitest-environment node */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clientIp = "198.51.100.80";
const originalContent = "A real review for exercising anonymous mutation quotas.";

function request(method: string, body?: unknown, options: { cookie?: string; attempt?: number; ip?: string } = {}) {
  return new NextRequest("http://localhost/api/reviews", {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-vercel-forwarded-for": options.ip ?? clientIp,
      // Neither spoofable forwarding headers nor browser identity reset quotas.
      "x-forwarded-for": "203.0.113." + (options.attempt ?? 0),
      "user-agent": "ReviewQuotaTest/" + (options.attempt ?? 0),
      ...(options.cookie ? { cookie: "jfp_uid=" + options.cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

function clearReviews() {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_review_store__;
}

beforeEach(() => {
  // Exercise real limiters and stores, isolated from other tests' request counts.
  vi.resetModules();
  // Local stores are explicit test-mode fixtures. The trusted Vercel header
  // still takes precedence over every spoofed forwarding header below.
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_USER_ID_SECRET", "review-quota-private-test-signing-secret");
  vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  clearReviews();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearReviews();
});

describe("review mutation quotas", () => {
  it.each(["vote", "report"] as const)(
    "does not reopen an exhausted IP quota after more than 10,000 cookie resets (%s)",
    async (operation) => {
      const store = await import("@/lib/reviews/review-store");
      const route = operation === "vote"
        ? await import("./[id]/vote/route")
        : await import("./[id]/report/route");
      const limit = operation === "vote" ? 30 : 10;
      const seed = (id: string) => store.submitReview({
        contentType: "prompt", contentId: id, userId: "author",
        rating: "up", content: originalContent,
      }).review;
      const target = seed("quota-target");
      const reports = operation === "report"
        ? Array.from({ length: limit }, (_, i) => seed("report-target-" + i))
        : [];
      const body = operation === "vote" ? { isHelpful: true } : { reason: "Needs moderation" };
      const statuses: Record<number, number> = {};
      let deniedIdentities = 0;
      let firstVoteCookie: string | undefined;

      // This exceeds the real in-memory limiter's bucket capacity. The old
      // parallel user/IP checks admitted new mutations once rejected requests'
      // fresh user buckets evicted the IP bucket. Freeze Date to test eviction,
      // rather than accidentally opening a legitimate new rate-limit window.
      for (let attempt = 0; attempt < 10_050; attempt += 1) {
        const review = reports[attempt] ?? target;
        const response = await route.POST(request("POST", body, { attempt }), context(review.id));
        if (attempt === 0 && operation === "vote") firstVoteCookie = response.cookies.get("jfp_uid")?.value;
        statuses[response.status] = (statuses[response.status] ?? 0) + 1;
        if (response.status === 429 && response.headers.has("set-cookie")) deniedIdentities += 1;
      }

      expect(statuses).toEqual({ 200: limit, 429: 10_050 - limit });
      expect(deniedIdentities).toBe(0);
      expect(store.getReviewById(target.id)).toMatchObject({
        reported: false, helpfulCount: operation === "vote" ? limit : 0,
      });

      const denied = await route.POST(request("POST", body), context(target.id));
      expect(denied.status).toBe(429);
      expect(denied.headers.get("cache-control")).toContain("no-store");
      expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);

      // Unrelated clients still work, and the exhausted client recovers when
      // its original window expires. Denied attempts do not extend that window.
      const otherTarget = operation === "report" ? seed("other-report") : target;
      const otherClient = await route.POST(request("POST", body, { ip: "198.51.100.81" }), context(otherTarget.id));
      expect(otherClient.status).toBe(200);
      vi.setSystemTime(new Date("2026-12-01T12:01:01Z"));
      // Reuse the signed vote owner: quota expiry permits an update, not a
      // second vote from the same browser after its cookie has been discarded.
      const recovered = await route.POST(request("POST", body, { cookie: firstVoteCookie }), context(target.id));
      expect(recovered.status).toBe(200);
    },
    30_000
  );

  it("shares the write budget across create, edit and delete while preserving ownership and window expiry", async () => {
    const create = await import("./route");
    const detail = await import("./[id]/route");
    const store = await import("@/lib/reviews/review-store");
    let cookie: string | undefined;
    let reviewId = "";
    const body = {
      contentType: "prompt", contentId: "shared-write-budget", rating: "up", content: originalContent,
    };

    for (let attempt = 0; attempt < 20; attempt += 1) {
      let response;
      if (attempt % 3 === 0) {
        response = await create.POST(request("POST", body, { cookie, attempt }));
        expect(response.status).toBe(200);
        cookie ??= response.cookies.get("jfp_uid")?.value;
        reviewId = (await response.json()).review.id;
      } else if (attempt % 3 === 1) {
        response = await detail.PUT(request("PUT", { content: "Edited review number " + attempt }, { cookie, attempt }), context(reviewId));
      } else {
        response = await detail.DELETE(request("DELETE", undefined, { cookie, attempt }), context(reviewId));
      }
      expect(response.status).toBe(200);
    }
    expect(cookie).toBeTruthy();
    const saved = store.getReviewById(reviewId);
    expect(saved?.content).toBe("Edited review number 19");

    const denied = await Promise.all([
      // Clearing cookies cannot create a new review through the collection route.
      create.POST(request("POST", body, { attempt: 20 })),
      detail.PUT(request("PUT", { content: "An update over the shared limit." }, { cookie, attempt: 21 }), context(reviewId)),
      detail.DELETE(request("DELETE", undefined, { cookie, attempt: 22 }), context(reviewId)),
    ]);
    for (const response of denied) {
      expect(response.status).toBe(429);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(store.getReviewById(reviewId)).toEqual(saved);
    expect((await detail.GET(request("GET"), context(reviewId))).status).toBe(200);

    vi.setSystemTime(new Date("2026-12-01T13:00:01Z"));
    const updated = await detail.PUT(request("PUT", { content: "The owner can edit after the window expires." }, { cookie }), context(reviewId));
    expect(updated.status).toBe(200);
    const deleted = await detail.DELETE(request("DELETE", undefined, { cookie }), context(reviewId));
    expect(deleted.status).toBe(200);
    expect(store.getReviewById(reviewId)).toBeNull();
  });

  it.each(["create", "edit", "delete", "vote", "report"] as const)(
    "returns 503 without issuing an identity or reaching review storage when the %s quota backend is unavailable",
    async (operation) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://review-quota.test");
      vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "review-quota-test-token");
      vi.stubEnv("JFP_USER_ID_SECRET", undefined);
      const backend = vi.fn<(input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>>(
        async () => new Response(null, { status: 503 })
      );
      vi.stubGlobal("fetch", backend);

      let response;
      if (operation === "create") {
        response = await (await import("./route")).POST(request("POST", {}));
      } else if (operation === "edit" || operation === "delete") {
        const route = await import("./[id]/route");
        response = operation === "edit"
          ? await route.PUT(request("PUT", {}), context("quota-target"))
          : await route.DELETE(request("DELETE"), context("quota-target"));
      } else {
        const route = operation === "vote"
          ? await import("./[id]/vote/route")
          : await import("./[id]/report/route");
        response = await route.POST(request("POST", {}), context("quota-target"));
      }

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("retry-after")).toBe("5");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({ error: "Reviews are temporarily unavailable. Please try again later." });
      expect(backend).toHaveBeenCalledTimes(1);
      // The only request is the real limiter's atomic quota check, not a read
      // or write of the review repository after a failed admission check.
      const init = backend.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(init.body))[0]).toBe("EVAL");
    }
  );
});

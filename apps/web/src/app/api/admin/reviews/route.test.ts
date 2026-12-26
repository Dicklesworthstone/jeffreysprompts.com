/** @vitest-environment node */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Review } from "@/lib/reviews/review-store";

const adminToken = "test-private-review-admin-token";
let memory: typeof import("@/lib/reviews/review-store");
let GET: typeof import("./route").GET;
let PATCH: typeof import("./[id]/route").PATCH;

async function loadRoutes() {
  vi.resetModules();
  memory = await import("@/lib/reviews/review-store");
  ({ GET } = await import("./route"));
  ({ PATCH } = await import("./[id]/route"));
}

function request(method = "GET", body?: unknown, token: string | null = adminToken, query = "") {
  return new NextRequest("https://jeffreysprompts.com/api/admin/reviews" + query, {
    method,
    headers: {
      ...(token === null ? {} : { "x-jfp-admin-token": token }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function context(reviewId: string) {
  return { params: Promise.resolve({ id: reviewId }) };
}

function seed(userId = "author", contentId = "idea-wizard", contentType: Review["contentType"] = "prompt") {
  const saved = memory.submitReview({
    contentType, contentId, userId, displayName: "Review author",
    rating: "up", content: "A useful review awaiting an operator decision.",
  });
  memory.voteReview({ reviewId: saved.review.id, visitorId: "reader", isHelpful: true });
  memory.submitAuthorResponse({ reviewId: saved.review.id, authorId: "content-author", content: "Thank you for the feedback." });
  memory.reportReview({ reviewId: saved.review.id, reporterId: "private-reporter", reason: "Please review this text." });
  return memory.getReviewById(saved.review.id)!;
}

function decision(review: Review, action: "restore" | "remove" = "restore") {
  return { action, expectedUpdatedAt: review.updatedAt, expectedReportedAt: review.reportInfo!.createdAt };
}

beforeEach(async () => {
  // Production refuses to keep reviews in memory; the token is required here all the same.
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_ADMIN_TOKEN", adminToken);
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", "false");
  // Operator moderation uses its own private credential, without anonymous cookies.
  vi.stubEnv("JFP_USER_ID_SECRET", undefined);
  vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
  delete (globalThis as unknown as Record<string, unknown>).__jfp_review_store__;
  await loadRoutes();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

describe("written review moderation authorization and queue", () => {
  it.each([null, "wrong-token"])("rejects credential %s before touching the shared backend", async token => {
    const review = seed();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://reviews-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "redis-token");
    await loadRoutes();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const response of [
      await GET(request("GET", undefined, token)),
      await PATCH(request("PATCH", decision(review), token), context(review.id)),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("denies unconfigured production admin access even when a token is supplied", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("JFP_ADMIN_TOKEN", undefined);
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "admin_token_not_configured" });
  });

  it.each([
    ["support", false, false], ["moderator", true, false],
    ["admin", true, true], ["super_admin", true, true],
  ])("derives %s capabilities from the server role", async (role, canRestore, canRemove) => {
    vi.stubEnv("JFP_ADMIN_ROLE", role as string);
    seed();
    const req = new NextRequest("https://jeffreysprompts.com/api/admin/reviews", {
      headers: { authorization: "Bearer " + adminToken, "x-jfp-admin-role": "super_admin" },
    });
    const response = await GET(req);
    expect(response.status).toBe(200);
    expect((await response.json()).permissions).toEqual({ canRestore, canRemove, canViewUser: true });
    expect(response.cookies.get("jfp_uid")).toBeUndefined();
  });

  it("paginates reported reviews with the real author identity while redacting reporter identities", async () => {
    seed("prompt-owner");
    vi.setSystemTime(new Date("2026-03-02T00:00:00.000Z"));
    const bundle = seed("bundle-owner", "starter", "bundle");
    memory.submitReview({ contentType: "prompt", contentId: "idea-wizard", userId: "unreported", rating: "up", content: "An unreported review that is already visible." });
    const response = await GET(request("GET", undefined, adminToken, "?page=2&limit=1"));
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("private");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(payload.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });
    expect(payload.reviews).toHaveLength(1);
    expect(payload.reviews[0]).toMatchObject({
      id: bundle.id, contentType: "bundle", contentId: "starter", content: bundle.content,
      report: { reason: "Please review this text.", createdAt: bundle.reportInfo!.createdAt },
    });
    expect(payload.reviews[0].userId).toBe("bundle-owner");
    expect(payload.reviews[0]).not.toHaveProperty("reportInfo");
    expect(payload.reviews[0].report).not.toHaveProperty("reporterId");
    expect(JSON.stringify(payload)).not.toContain("private-reporter");
  });

  it.each(["?page=0", "?page=1.5", "?limit=0", "?limit=51", "?page=9007199254740991&limit=50"])(
    "rejects unbounded or malformed pagination %s", async query => {
      expect((await GET(request("GET", undefined, adminToken, query))).status).toBe(400);
    }
  );
});

describe("written review moderation decisions", () => {
  it("lets a moderator restore the exact queue version and its public review state", async () => {
    vi.stubEnv("JFP_ADMIN_ROLE", "moderator");
    const review = seed();
    const response = await PATCH(request("PATCH", decision(review)), context(review.id));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, action: "restore", reviewId: review.id });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.cookies.get("jfp_uid")).toBeUndefined();
    expect(memory.getReviewById(review.id)).toMatchObject({
      reported: false, reportInfo: null, helpfulCount: 1,
      authorResponse: { content: "Thank you for the feedback." },
    });
    expect(memory.getReviewSummary(review)).toMatchObject({ totalReviews: 1, averageHelpfulness: 100 });
    expect((await (await GET(request())).json()).pagination.total).toBe(0);
  });

  it.each([["support", "restore"], ["support", "remove"], ["moderator", "remove"]] as const)(
    "denies %s permission to %s", async (role, action) => {
      vi.stubEnv("JFP_ADMIN_ROLE", role);
      const review = seed();
      const response = await PATCH(request("PATCH", decision(review, action)), context(review.id));
      expect(response.status).toBe(403);
      expect(memory.getReviewById(review.id)?.reported).toBe(true);
    }
  );

  it("lets an admin remove the review together with its votes and queued report", async () => {
    const review = seed();
    const response = await PATCH(request("PATCH", decision(review, "remove")), context(review.id));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, action: "remove", reviewId: review.id });
    expect(memory.getReviewById(review.id)).toBeNull();
    expect(memory.getVote({ reviewId: review.id, visitorId: "reader" })).toBeNull();
    expect((await (await GET(request())).json()).pagination.total).toBe(0);
  });

  it("rejects an edit that happened within the same millisecond after the queue was loaded", async () => {
    const review = seed();
    const staleDecision = decision(review);
    const edited = memory.submitReview({ ...review, displayName: undefined, content: "The author changed the text after it was reported." });
    expect(edited.review.updatedAt > review.updatedAt).toBe(true);
    const response = await PATCH(request("PATCH", staleDecision), context(review.id));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("review_changed");
    expect(memory.getReviewById(review.id)).toMatchObject({ reported: true, content: edited.review.content });
  });

  it("rejects replay against a newly reported review after restoration without advancing the wall clock", async () => {
    const review = seed();
    const staleDecision = decision(review, "remove");
    expect((await PATCH(request("PATCH", decision(review)), context(review.id))).status).toBe(200);
    memory.reportReview({ reviewId: review.id, reporterId: "new-reporter", reason: "A new report" });
    expect((await PATCH(request("PATCH", staleDecision), context(review.id))).status).toBe(409);
    expect(memory.getReviewById(review.id)).toMatchObject({ reported: true, reportInfo: { reason: "A new report" } });
  });

  it("returns 404 if the review disappeared before the decision", async () => {
    const review = seed();
    memory.deleteReview({ reviewId: review.id, userId: review.userId });
    expect((await PATCH(request("PATCH", decision(review)), context(review.id))).status).toBe(404);
  });

  it.each([null, [], {}, { action: "ban" }, {
    action: "restore", expectedUpdatedAt: "2026-02-30T00:00:00.000Z", expectedReportedAt: "2026-03-01T00:00:00.000Z",
  }])("rejects invalid decision input %j", async body => {
    const review = seed();
    expect((await PATCH(request("PATCH", body), context(review.id))).status).toBe(400);
    expect(memory.getReviewById(review.id)?.reported).toBe(true);
  });
});

describe("moderation shared-backend failures", () => {
  it.each(["GET", "PATCH"])("fails closed for %s instead of using local review records", async method => {
    const review = seed();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://reviews-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "redis-token");
    await loadRoutes();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Backend detail", { status: 503 })));
    const response = method === "GET" ? await GET(request()) : await PATCH(request("PATCH", decision(review)), context(review.id));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual({ error: "Reviews are temporarily unavailable. Please try again later." });
    expect(memory.getReviewById(review.id)?.reported).toBe(true);
  });

  it.each(["restore", "remove"] as const)("does not acknowledge %s when its read succeeds but its atomic write fails", async action => {
    const review = seed();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://reviews-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "redis-token");
    await loadRoutes();
    const fetchMock = vi.fn((_url, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body));
      return Promise.resolve(args[0] === "HGET"
        ? Response.json({ result: JSON.stringify(review) })
        : Response.json({ error: "Atomic write failed" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    expect((await PATCH(request("PATCH", decision(review, action)), context(review.id))).status).toBe(503);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(String(init?.body))[0] === "EVAL")).toBe(true);
    expect(memory.getReviewById(review.id)?.reported).toBe(true);
  });
});

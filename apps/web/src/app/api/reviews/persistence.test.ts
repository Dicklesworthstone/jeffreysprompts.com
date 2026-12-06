/** @vitest-environment node */
import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  createRateLimiter: () => ({
    check: async () => ({ allowed: true, remaining: 100, retryAfterSeconds: 0 }),
  }),
}));

type Routes = {
  reviews: typeof import("./route");
  review: typeof import("./[id]/route");
  vote: typeof import("./[id]/vote/route");
  report: typeof import("./[id]/report/route");
  response: typeof import("./[id]/respond/route");
};
let routes: Routes;
let reviewId: string;
let record: unknown;
let ownerCookie: string;
let visitorCookie: string;

function request(method = "GET", body?: unknown, owner = false) {
  const req = new NextRequest("http://localhost/api/reviews?contentType=prompt&contentId=idea-wizard", {
    method, ...(body === undefined ? {} : {
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
  });
  req.cookies.set("jfp_uid", owner ? ownerCookie : visitorCookie);
  return req;
}

function context() {
  return { params: Promise.resolve({ id: reviewId }) };
}

async function expectUnavailable(response: NextResponse) {
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("retry-after")).toBe("5");
  expect(response.cookies.get("jfp_uid")).toBeUndefined();
  expect(await response.json()).toEqual({
    error: "Reviews are temporarily unavailable. Please try again later.",
  });
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JFP_USER_ID_SECRET", "test-private-review-route-key");
  vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://reviews-redis.test");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-review-token");
  vi.resetModules();
  delete (globalThis as unknown as Record<string, unknown>).__jfp_review_store__;
  const identity = await import("@/lib/user-id");
  ownerCookie = identity.createUserIdCookieValue("owner");
  visitorCookie = identity.createUserIdCookieValue("visitor");
  const memory = await import("@/lib/reviews/review-store");
  const saved = memory.submitReview({
    contentType: "prompt", contentId: "idea-wizard", userId: "owner",
    rating: "up", content: "A review that exists in the configured shared backend.",
  });
  record = saved.review;
  reviewId = saved.review.id;
  const [reviews, review, vote, report, response] = await Promise.all([
    import("./route"), import("./[id]/route"), import("./[id]/vote/route"),
    import("./[id]/report/route"), import("./[id]/respond/route"),
  ]);
  routes = { reviews, review, vote, report, response };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("review persistence failures at the HTTP boundary", () => {
  const handlers: Array<[string, () => Promise<NextResponse>]> = [
    ["list GET", () => routes.reviews.GET(request())],
    ["create POST", () => routes.reviews.POST(request("POST", {
      contentType: "prompt", contentId: "idea-wizard", rating: "up",
      content: "This review must never be accepted into temporary memory.",
    }, true))],
    ["detail GET", () => routes.review.GET(request(), context())],
    ["edit PUT", () => routes.review.PUT(request("PUT", { content: "An edited review." }, true), context())],
    ["delete DELETE", () => routes.review.DELETE(request("DELETE", undefined, true), context())],
    ["vote GET", () => routes.vote.GET(request(), context())],
    ["vote POST", () => routes.vote.POST(request("POST", { isHelpful: true }), context())],
    ["report POST", () => routes.report.POST(request("POST", { reason: "Needs review" }), context())],
    ["response POST", () => routes.response.POST(request("POST", { content: "An author response." }), context())],
    ["response DELETE", () => routes.response.DELETE(request("DELETE"), context())],
  ];

  it.each(handlers)("%s returns 503 instead of using a populated local memory store", async (_name, call) => {
    const fetchMock = vi.fn((_url, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body));
      // Keep the independent moderation backend healthy while review storage
      // fails, so each route still reaches the persistence failure under test.
      return Promise.resolve(args[0] === "HGET" && args[1] === "jfp:{moderation:v1}:records"
        ? Response.json({ result: null })
        : new Response("Internal backend detail", { status: 503 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await expectUnavailable(await call());
    expect(fetchMock).toHaveBeenCalled();
  });

  const mutations: Array<[string, () => Promise<NextResponse>]> = [
    ["edit", () => routes.review.PUT(request("PUT", { rating: "down" }, true), context())],
    ["delete", () => routes.review.DELETE(request("DELETE", undefined, true), context())],
    ["vote", () => routes.vote.POST(request("POST", { isHelpful: true }), context())],
    ["report", () => routes.report.POST(request("POST", { reason: "Needs review" }), context())],
  ];

  it.each(mutations)("does not acknowledge %s when reads succeed but the atomic write fails", async (_name, call) => {
    const fetchMock = vi.fn((_url, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body));
      return Promise.resolve(args[0] === "HGET"
        ? Response.json({ result: args[1] === "jfp:{moderation:v1}:records" ? null : JSON.stringify(record) })
        : Response.json({ error: "Redis mutation failed" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await expectUnavailable(await call());
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(String(init?.body))[0] === "EVAL")).toBe(true);
  });
});

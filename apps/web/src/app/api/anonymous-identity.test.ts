/** @vitest-environment node */
import { createHmac } from "crypto";
import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUserIdCookieValue, USER_ID_COOKIE_NAME } from "@/lib/user-id";
import { getReviewById, submitReview } from "@/lib/reviews/review-store";
import { createShareLink, getShareLinkByCode } from "@/lib/share-links/share-link-store";
import { createModerationAction } from "@/lib/moderation/action-store";
import { getFeature, submitFeature } from "@/lib/roadmap/roadmap-store";
import * as reviews from "./reviews/route";
import * as review from "./reviews/[id]/route";
import * as reviewVote from "./reviews/[id]/vote/route";
import * as reviewReport from "./reviews/[id]/report/route";
import * as reviewResponse from "./reviews/[id]/respond/route";
import * as shares from "./share/route";
import * as share from "./share/[code]/route";
import * as ownedShares from "./share/mine/route";
import * as history from "./history/route";
import * as ratings from "./ratings/route";
import * as roadmap from "./roadmap/route";
import * as feature from "./roadmap/[id]/route";
import * as featureVote from "./roadmap/[id]/vote/route";
import * as referralCode from "./referral/code/route";
import * as referralApply from "./referral/apply/route";
import * as referralStats from "./referral/stats/route";
import * as appeals from "./appeals/route";

// Exercise real handlers, signature validation and stores. Quota behavior is
// tested separately; an available limiter isolates the identity failure here.
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  createRateLimiter: () => ({
    check: async () => ({ allowed: true, remaining: 100, retryAfterSeconds: 0 }),
  }),
}));

const victimId = "publicly-visible-review-owner";
const originalReview = "This is the victim's original review content.";
const maliciousEdit = "An attacker should never be able to replace this review.";

function forgedCookie(userId = victimId): string {
  const signature = createHmac("sha256", "vercel-project:jeffreysprompts.com")
    .update("user-id:" + userId).digest("base64url");
  return userId + "." + signature;
}

function request(path: string, method = "GET", body?: unknown, cookie?: string) {
  const req = new NextRequest("http://localhost/api/" + path, {
    method,
    ...(body === undefined ? {} : {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  if (cookie) req.cookies.set(USER_ID_COOKIE_NAME, cookie);
  return req;
}

function idContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

function codeContext(code: string) {
  return { params: Promise.resolve({ code }) };
}

interface Fixture {
  reviewId: string;
  shareCode: string;
  featureId: string;
  actionId: string;
}

let fixture: Fixture;

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JFP_USER_ID_SECRET", undefined);
  vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "jeffreysprompts.com");
  vi.stubEnv("VERCEL_PROJECT_ID", undefined);
  vi.stubEnv("VERCEL_ORG_ID", undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});

  const stores = globalThis as unknown as Record<string, unknown>;
  for (const key of [
    "__jfp_review_store__", "__jfp_share_link_store__", "__jfp_roadmap_store__",
    "__jfp_moderation_action_store__", "__jfp_referral_store__", "__jfp_history_store__",
  ]) delete stores[key];

  const seededReview = submitReview({
    userId: victimId, contentType: "prompt", contentId: "idea-wizard",
    rating: "up", content: originalReview,
  }).review;
  const seededShare = await createShareLink({
    userId: victimId, contentType: "prompt", contentId: "idea-wizard",
  });
  const seededFeature = submitFeature({
    title: "A feature for identity regression tests",
    description: "A feature whose public details remain available without signing.",
  });
  const action = createModerationAction({
    userId: victimId, actionType: "warning", reason: "spam", performedBy: "moderator",
  });
  fixture = {
    reviewId: seededReview.id, shareCode: seededShare.linkCode,
    featureId: seededFeature.id, actionId: action.id,
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("production identity configuration", () => {
  const cases: Array<[string, (f: Fixture) => Promise<NextResponse>]> = [
    ["reviews POST", () => reviews.POST(request("reviews", "POST", {
      contentType: "prompt", contentId: "idea-wizard", rating: "up", content: maliciousEdit,
    }))],
    ["review PUT", f => review.PUT(request("reviews/" + f.reviewId, "PUT", {
      content: maliciousEdit,
    }, forgedCookie()), idContext(f.reviewId))],
    ["review DELETE", f => review.DELETE(request("reviews/" + f.reviewId, "DELETE", undefined, forgedCookie()), idContext(f.reviewId))],
    ["review vote GET", f => reviewVote.GET(request("reviews/" + f.reviewId + "/vote", "GET", undefined, forgedCookie()), idContext(f.reviewId))],
    ["review vote POST", f => reviewVote.POST(request("reviews/" + f.reviewId + "/vote", "POST", { isHelpful: true }), idContext(f.reviewId))],
    ["review report POST", f => reviewReport.POST(request("reviews/" + f.reviewId + "/report", "POST", {}), idContext(f.reviewId))],
    ["review response POST", f => reviewResponse.POST(request("reviews/" + f.reviewId + "/respond", "POST", { content: "A response" }, forgedCookie()), idContext(f.reviewId))],
    ["review response DELETE", f => reviewResponse.DELETE(request("reviews/" + f.reviewId + "/respond", "DELETE", undefined, forgedCookie()), idContext(f.reviewId))],
    ["share POST", () => shares.POST(request("share", "POST", { contentType: "prompt", contentId: "idea-wizard" }))],
    ["share PUT", f => share.PUT(request("share/" + f.shareCode, "PUT", { password: "attacker-password" }, forgedCookie()), codeContext(f.shareCode))],
    ["share DELETE", f => share.DELETE(request("share/" + f.shareCode, "DELETE", undefined, forgedCookie()), codeContext(f.shareCode))],
    ["owned shares GET", () => ownedShares.GET(request("share/mine"))],
    ["history GET", () => history.GET(request("history"))],
    ["history POST", () => history.POST(request("history", "POST", { resourceType: "prompt", resourceId: "idea-wizard" }))],
    ["history DELETE", () => history.DELETE(request("history", "DELETE"))],
    ["ratings POST", () => ratings.POST(request("ratings", "POST", { contentType: "prompt", contentId: "idea-wizard", value: "up" }))],
    ["roadmap POST", () => roadmap.POST(request("roadmap", "POST", { title: "A proposed feature", description: "A useful feature description longer than twenty characters." }))],
    ["roadmap detail GET", f => feature.GET(request("roadmap/" + f.featureId, "GET", undefined, forgedCookie()), idContext(f.featureId))],
    ["roadmap vote POST", f => featureVote.POST(request("roadmap/" + f.featureId + "/vote", "POST"), idContext(f.featureId))],
    ["roadmap vote DELETE", f => featureVote.DELETE(request("roadmap/" + f.featureId + "/vote", "DELETE"), idContext(f.featureId))],
    ["referral code GET", () => referralCode.GET(request("referral/code"))],
    ["referral code POST", () => referralCode.POST(request("referral/code", "POST"))],
    ["referral apply GET", () => referralApply.GET(request("referral/apply?code=unverified"))],
    ["referral apply POST", () => referralApply.POST(request("referral/apply", "POST", { code: "unverified" }))],
    ["referral stats GET", () => referralStats.GET(request("referral/stats"))],
    ["appeals POST", f => appeals.POST(request("appeals", "POST", {
      actionId: f.actionId, userEmail: "owner@example.test",
      explanation: "Please reconsider this moderation decision because the content was a legitimate contribution.",
    }, forgedCookie()))],
  ];

  it.each(cases)("%s returns 503 without granting ownership or mutating data", async (_name, call) => {
    const response = await call(fixture);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.cookies.get(USER_ID_COOKIE_NAME)).toBeUndefined();
    expect(await response.json()).toEqual({
      error: "identity_unavailable",
      message: "This service is temporarily unavailable. Please try again later.",
    });
    expect(getReviewById(fixture.reviewId)?.content).toBe(originalReview);
    expect((await getShareLinkByCode(fixture.shareCode))?.isActive).toBe(true);
    expect(getFeature(fixture.featureId)?.voteCount).toBe(0);
  });

  it("serves public reviews, ratings, shares and roadmap without requiring an identity", async () => {
    const responses = await Promise.all([
      reviews.GET(request("reviews?contentType=prompt&contentId=idea-wizard")),
      review.GET(request("reviews/" + fixture.reviewId), idContext(fixture.reviewId)),
      ratings.GET(request("ratings?contentType=prompt&contentId=idea-wizard")),
      share.GET(request("share/" + fixture.shareCode), codeContext(fixture.shareCode)),
      roadmap.GET(request("roadmap")),
      feature.GET(request("roadmap/" + fixture.featureId), idContext(fixture.featureId)),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200, 200, 200]);
  });
});

describe("public-metadata signatures cannot claim victim ownership", () => {
  beforeEach(() => {
    vi.stubEnv("JFP_USER_ID_SECRET", "test-private-production-signing-key");
  });

  it("rejects review edits/deletion signed with a public hostname, while the owner can update", async () => {
    const publicResponse = await review.GET(request("reviews/" + fixture.reviewId), idContext(fixture.reviewId));
    const publicUserId = (await publicResponse.json()).review.userId;
    expect(publicUserId).toBe(victimId);
    const attackCookie = forgedCookie(publicUserId);

    const update = await review.PUT(request("reviews/" + fixture.reviewId, "PUT", {
      content: maliciousEdit,
    }, attackCookie), idContext(fixture.reviewId));
    const deletion = await review.DELETE(request("reviews/" + fixture.reviewId, "DELETE", undefined, attackCookie), idContext(fixture.reviewId));
    expect([update.status, deletion.status]).toEqual([401, 401]);
    expect(getReviewById(fixture.reviewId)?.content).toBe(originalReview);

    // Keep the independent moderation service healthy for the signed owner.
    // Production enforcement correctly refuses writes without shared storage;
    // this test isolates identity verification from backend availability.
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://identity-moderation.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-moderation-token");
    const fetchMock = vi.fn(async (_url, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body));
      return command[0] === "HGET" && command[1] === "jfp:{moderation:v1}:records"
        ? Response.json({ result: null })
        : new Response("Unexpected persistence operation", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ownerUpdate = await review.PUT(request("reviews/" + fixture.reviewId, "PUT", {
      content: "The owner can still update their own review.",
    }, createUserIdCookieValue(victimId)), idContext(fixture.reviewId));
    expect(ownerUpdate.status).toBe(200);
    expect(getReviewById(fixture.reviewId)?.content).toBe("The owner can still update their own review.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects share settings/revocation and private listings signed with the public hostname", async () => {
    const attackCookie = forgedCookie();
    const update = await share.PUT(request("share/" + fixture.shareCode, "PUT", {
      password: "attacker-password",
    }, attackCookie), codeContext(fixture.shareCode));
    const deletion = await share.DELETE(request("share/" + fixture.shareCode, "DELETE", undefined, attackCookie), codeContext(fixture.shareCode));
    const listing = await ownedShares.GET(request("share/mine", "GET", undefined, attackCookie));
    expect([update.status, deletion.status]).toEqual([403, 403]);
    expect((await listing.json()).links).toEqual([]);
    expect(await getShareLinkByCode(fixture.shareCode)).toMatchObject({ isActive: true, passwordHash: null });

    const ownerDeletion = await share.DELETE(request("share/" + fixture.shareCode, "DELETE", undefined, createUserIdCookieValue(victimId)), codeContext(fixture.shareCode));
    expect(ownerDeletion.status).toBe(200);
    expect((await getShareLinkByCode(fixture.shareCode))?.isActive).toBe(false);
  });
});

/** @vitest-environment node */
import { NextRequest, type NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import type { ActionType, ModerationAction } from "./action-store";

const VISITOR = "restricted-community-visitor";
const OTHER_VISITOR = "another-community-visitor";
const ADMIN_TOKEN = "moderation-integration-admin-token";
const PROMPT_ID = prompts[0].id;
const ORIGINAL_REVIEW = "A useful review that should remain unchanged while its author is suspended.";

async function loadApplication() {
  const [identity, admin, ratings, reviews, review, reviewVote, reviewReport,
    roadmap, roadmapComment, roadmapVote, share, shareLink, referralApply, referralCode,
    ratingStore, reviewStore, roadmapStore, shareStore, referralStore, guard, status] = await Promise.all([
    import("@/lib/user-id"),
    import("@/app/api/admin/moderation/users/[id]/route"),
    import("@/app/api/ratings/route"),
    import("@/app/api/reviews/route"),
    import("@/app/api/reviews/[id]/route"),
    import("@/app/api/reviews/[id]/vote/route"),
    import("@/app/api/reviews/[id]/report/route"),
    import("@/app/api/roadmap/route"),
    import("@/app/api/roadmap/[id]/comments/route"),
    import("@/app/api/roadmap/[id]/vote/route"),
    import("@/app/api/share/route"),
    import("@/app/api/share/[code]/route"),
    import("@/app/api/referral/apply/route"),
    import("@/app/api/referral/code/route"),
    import("@/lib/ratings/rating-store"),
    import("@/lib/reviews/review-repository"),
    import("@/lib/roadmap/roadmap-repository"),
    import("@/lib/share-links/share-link-store"),
    import("@/lib/referral/referral-store"),
    import("./moderation-http"),
    import("@/app/api/moderation/status/route"),
  ]);
  return { identity, admin, ratings, reviews, review, reviewVote, reviewReport,
    roadmap, roadmapComment, roadmapVote, share, shareLink, referralApply, referralCode,
    ratingStore, reviewStore, roadmapStore, shareStore, referralStore, guard, status };
}

let app: Awaited<ReturnType<typeof loadApplication>>;

function clearStores() {
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const key of [
    "__jfp_moderation_action_store__", "__jfp_rating_store__", "__jfp_review_store__",
    "__jfp_roadmap_store__", "__jfp_share_link_store__", "__jfp_referral_store__",
  ]) delete globals[key];
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_USER_ID_SECRET", "community-moderation-test-signing-key");
  vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
  vi.stubEnv("JFP_ADMIN_TOKEN", ADMIN_TOKEN);
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  clearStores();
  app = await loadApplication();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  clearStores();
});

function request(path: string, method = "GET", body?: unknown, userId = VISITOR) {
  return new NextRequest("http://localhost" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-vercel-forwarded-for": "198.51.100.92",
      cookie: "jfp_uid=" + app.identity.createUserIdCookieValue(userId),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

function shareContext(code: string) {
  return { params: Promise.resolve({ code }) };
}

async function adminCommand(body: unknown, userId = VISITOR) {
  return app.admin.POST(new NextRequest("http://localhost/api/admin/moderation/users/" + userId, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-jfp-admin-token": ADMIN_TOKEN },
    body: JSON.stringify(body),
  }), context(userId));
}

async function restrict(actionType: ActionType = "ban"): Promise<ModerationAction> {
  const response = await adminCommand({
    actionType, reason: "spam", details: "staff-only incident context",
    internalNotes: "staff-only investigation notes",
    ...(actionType === "suspension" ? { durationDays: 1 } : {}),
  });
  expect(response.status).toBe(201);
  return (await response.json()).action;
}

async function reverse(action: ModerationAction) {
  const response = await adminCommand({ action: "reverse", actionId: action.id, reason: "Restriction resolved." });
  expect(response.status).toBe(200);
}

async function expectRestricted(response: NextResponse, action: ModerationAction) {
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
  expect(response.headers.get("set-cookie")).toBeNull();
  const payload = await response.json();
  expect(payload).toMatchObject({
    code: "moderation_restricted",
    status: action.actionType === "ban" ? "banned" : "suspended",
    actionId: action.id,
    endsAt: action.endsAt,
    redirectTo: "/suspended",
  });
  expect(payload.message).toBeTruthy();
  expect(payload.error).toBe(payload.message);
  expect(JSON.stringify(payload)).not.toContain("staff-only");
}

function seedReview(userId = OTHER_VISITOR) {
  return app.reviewStore.submitReview({
    contentType: "prompt", contentId: PROMPT_ID, userId,
    rating: "up", content: ORIGINAL_REVIEW,
  });
}

function seedFeature(userId = OTHER_VISITOR) {
  return app.roadmapStore.roadmapRepository.submit({
    title: "Useful community feature",
    description: "A detailed feature request for testing real community moderation.",
    submittedBy: userId,
  });
}

interface Mutation {
  call: () => Promise<NextResponse>;
  read: () => unknown | Promise<unknown>;
  successStatus: number;
}

const mutations: Array<{ name: string; prepare: () => Promise<Mutation> }> = [
  {
    name: "rating submission",
    prepare: async () => ({
      call: () => app.ratings.POST(request("/api/ratings", "POST", {
        contentType: "prompt", contentId: PROMPT_ID, value: "up",
        userId: OTHER_VISITOR, // A payload cannot override the signed visitor cookie.
      })),
      read: () => app.ratingStore.getUserRating({ contentType: "prompt", contentId: PROMPT_ID, userId: VISITOR }),
      successStatus: 200,
    }),
  },
  {
    name: "review submission",
    prepare: async () => ({
      call: () => app.reviews.POST(request("/api/reviews", "POST", {
        contentType: "prompt", contentId: PROMPT_ID, rating: "up", content: ORIGINAL_REVIEW,
      })),
      read: () => app.reviewStore.getUserReview({ contentType: "prompt", contentId: PROMPT_ID, userId: VISITOR }),
      successStatus: 200,
    }),
  },
  {
    name: "review editing",
    prepare: async () => {
      const { review } = await seedReview(VISITOR);
      return {
        call: () => app.review.PUT(request("/api/reviews/" + review.id, "PUT", {
          content: "An updated review after the restriction has been reversed.",
        }), context(review.id)),
        read: () => app.reviewStore.getReviewById(review.id),
        successStatus: 200,
      };
    },
  },
  {
    name: "review voting",
    prepare: async () => {
      const { review } = await seedReview();
      return {
        call: () => app.reviewVote.POST(request("/api/reviews/" + review.id + "/vote", "POST", {
          isHelpful: true,
        }), context(review.id)),
        read: () => app.reviewStore.getReviewById(review.id),
        successStatus: 200,
      };
    },
  },
  {
    name: "review reporting",
    prepare: async () => {
      const { review } = await seedReview();
      return {
        call: () => app.reviewReport.POST(request("/api/reviews/" + review.id + "/report", "POST", {
          reason: "This review needs attention.",
        }), context(review.id)),
        read: () => app.reviewStore.getReviewById(review.id),
        successStatus: 200,
      };
    },
  },
  {
    name: "roadmap submission",
    prepare: async () => ({
      call: () => app.roadmap.POST(request("/api/roadmap", "POST", {
        title: "A useful new feature",
        description: "A detailed feature request with enough context for maintainers.",
      })),
      read: () => app.roadmapStore.roadmapRepository.all(),
      successStatus: 201,
    }),
  },
  {
    name: "roadmap comments",
    prepare: async () => {
      const feature = await seedFeature();
      return {
        call: () => app.roadmapComment.POST(request("/api/roadmap/" + feature.id + "/comments", "POST", {
          content: "This would help with my daily work.",
        }), context(feature.id)),
        read: () => app.roadmapStore.roadmapRepository.detail(feature.id, VISITOR),
        successStatus: 201,
      };
    },
  },
  {
    name: "roadmap voting",
    prepare: async () => {
      const feature = await seedFeature();
      return {
        call: () => app.roadmapVote.POST(request("/api/roadmap/" + feature.id + "/vote", "POST"), context(feature.id)),
        read: () => app.roadmapStore.roadmapRepository.detail(feature.id, VISITOR),
        successStatus: 200,
      };
    },
  },
  {
    name: "share creation",
    prepare: async () => ({
      call: () => app.share.POST(request("/api/share", "POST", { contentType: "prompt", contentId: PROMPT_ID })),
      read: () => app.shareStore.listShareLinks({ userId: VISITOR }),
      successStatus: 200,
    }),
  },
  {
    name: "share settings",
    prepare: async () => {
      const link = await app.shareStore.createShareLink({ userId: VISITOR, contentType: "prompt", contentId: PROMPT_ID });
      return {
        call: () => app.shareLink.PUT(request("/api/share/" + link.linkCode, "PUT", {
          expiresAt: "2026-12-03T12:00:00Z",
        }), shareContext(link.linkCode)),
        read: () => app.shareStore.getShareLinkByCode(link.linkCode),
        successStatus: 200,
      };
    },
  },
  {
    name: "referral application",
    prepare: async () => {
      const code = app.referralStore.getOrCreateReferralCode(OTHER_VISITOR).code;
      return {
        call: () => app.referralApply.POST(request("/api/referral/apply", "POST", { code })),
        read: () => app.referralStore.getReferralByReferee(VISITOR),
        successStatus: 200,
      };
    },
  },
];

describe("moderation enforced by real community routes", () => {
  it.each(mutations)("$name stops without changing storage and resumes after an administrator reverses the ban", async ({ prepare }) => {
    const mutation = await prepare();
    const before = structuredClone(await mutation.read());
    const action = await restrict();

    await expectRestricted(await mutation.call(), action);
    expect(await mutation.read()).toEqual(before);

    await reverse(action);
    expect((await mutation.call()).status).toBe(mutation.successStatus);
    expect(await mutation.read()).not.toEqual(before);
  });

  it("restores contribution access at the exact end of a temporary suspension", async () => {
    const action = await restrict("suspension");
    const post = () => app.ratings.POST(request("/api/ratings", "POST", {
      contentType: "prompt", contentId: PROMPT_ID, value: "up",
    }));
    await expectRestricted(await post(), action);
    expect(await app.ratingStore.getUserRating({ contentType: "prompt", contentId: PROMPT_ID, userId: VISITOR })).toBeNull();

    vi.setSystemTime(new Date(action.endsAt!));
    expect((await post()).status).toBe(200);
    expect(await app.ratingStore.getUserRating({ contentType: "prompt", contentId: PROMPT_ID, userId: VISITOR })).toBe("up");
  });

  it("retains an independent suspension after reversing a ban and does not expire an indefinite suspension", async () => {
    const suspension = await restrict("indefinite_suspension");
    const ban = await restrict("ban");
    await reverse(ban);
    vi.setSystemTime(new Date("2028-12-01T12:00:00Z"));
    await expectRestricted(await app.ratings.POST(request("/api/ratings", "POST", {
      contentType: "prompt", contentId: PROMPT_ID, value: "up",
    })), suspension);
  });

  it("allows warnings and keeps restrictions scoped to the signed visitor identity", async () => {
    await restrict("warning");
    const body = { contentType: "prompt", contentId: PROMPT_ID, value: "up" };
    expect((await app.ratings.POST(request("/api/ratings", "POST", body))).status).toBe(200);

    await restrict("ban");
    // One network has one vote per prompt, so the other visitor rates another prompt.
    const other = { ...body, contentId: "robot-mode-maker" };
    expect((await app.ratings.POST(request("/api/ratings", "POST", other, OTHER_VISITOR))).status).toBe(200);
    expect(await app.ratingStore.getUserRating({ contentType: "prompt", contentId: other.contentId, userId: OTHER_VISITOR })).toBe("up");
  });

  it("keeps existing content readable and lets a restricted owner remove their contributions", async () => {
    const { review } = await seedReview(VISITOR);
    const feature = await seedFeature(VISITOR);
    const link = await app.shareStore.createShareLink({ userId: VISITOR, contentType: "prompt", contentId: PROMPT_ID });
    const code = app.referralStore.getOrCreateReferralCode(VISITOR).code;
    await restrict();

    expect((await app.review.GET(request("/api/reviews/" + review.id), context(review.id))).status).toBe(200);
    expect((await app.shareLink.GET(request("/api/share/" + link.linkCode), shareContext(link.linkCode))).status).toBe(200);
    const referral = await app.referralCode.GET(request("/api/referral/code"));
    expect(referral.status).toBe(200);
    expect((await referral.json()).data.code).toBe(code);

    expect((await app.review.DELETE(request("/api/reviews/" + review.id, "DELETE"), context(review.id))).status).toBe(200);
    expect(await app.reviewStore.getReviewById(review.id)).toBeNull();
    expect((await app.roadmapVote.DELETE(request("/api/roadmap/" + feature.id + "/vote", "DELETE"), context(feature.id))).status).toBe(200);
    expect((await app.roadmapStore.roadmapRepository.detail(feature.id, VISITOR))?.hasVoted).toBe(false);
    expect((await app.shareLink.DELETE(request("/api/share/" + link.linkCode, "DELETE"), shareContext(link.linkCode))).status).toBe(200);
    expect((await app.shareStore.getShareLinkByCode(link.linkCode))?.isActive).toBe(false);
  });

  it("spends the existing network quota before looking up a restricted visitor", async () => {
    const action = await restrict();
    const post = () => app.ratings.POST(request("/api/ratings", "POST", {
      contentType: "prompt", contentId: PROMPT_ID, value: "up",
    }));
    for (let attempt = 0; attempt < 30; attempt++) await expectRestricted(await post(), action);
    expect((await post()).status).toBe(429);
    expect(await app.ratingStore.getUserRating({ contentType: "prompt", contentId: PROMPT_ID, userId: VISITOR })).toBeNull();
  });

  it("fails closed in production when moderation storage is unconfigured, without accepting a write", async () => {
    await restrict();
    // Other repositories were intentionally initialized in memory for this
    // test. The moderation repository must refuse that production fallback.
    vi.stubEnv("NODE_ENV", "production");
    const response = await app.ratings.POST(request("/api/ratings", "POST", {
      contentType: "prompt", contentId: PROMPT_ID, value: "up",
    }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "moderation_unavailable" });
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await app.ratingStore.getUserRating({ contentType: "prompt", contentId: PROMPT_ID, userId: VISITOR })).toBeNull();
  });

  it("fails closed for partially configured moderation storage outside production", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://moderation.example.test");
    const response = await app.guard.checkCommunityWriteAccess(VISITOR);
    expect(response?.status).toBe(503);
    expect(await response?.json()).toMatchObject({ code: "moderation_unavailable" });
    expect(response?.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response?.headers.get("retry-after")).toBe("5");
  });
});

describe("visitor moderation status", () => {
  it.each([undefined, "unsigned-visitor-cookie"])("returns active without issuing an identity for an absent or invalid cookie: %s", async (cookie) => {
    // Anonymous reads remain available even when production has no moderation
    // backend; there is no authenticated identity to look up or restrict.
    vi.stubEnv("NODE_ENV", "production");
    const response = await app.status.GET(new NextRequest("http://localhost/api/moderation/status", {
      headers: cookie ? { cookie: "jfp_uid=" + cookie } : {},
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ allowed: true, status: { status: "active" } });
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("returns only the signed visitor's public restriction and reflects reversals", async () => {
    const action = await restrict("suspension");
    const response = await app.status.GET(request("/api/moderation/status?userId=" + OTHER_VISITOR));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      allowed: false,
      status: { status: "suspended", actionId: action.id, actionType: "suspension", endsAt: action.endsAt },
      redirectTo: "/suspended",
    });
    expect(JSON.stringify(payload)).not.toContain("staff-only");
    expect(payload).not.toHaveProperty("actions");
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("set-cookie")).toBeNull();

    const other = await app.status.GET(request("/api/moderation/status?userId=" + VISITOR, "GET", undefined, OTHER_VISITOR));
    expect(await other.json()).toEqual({ allowed: true, status: { status: "active" } });
    await reverse(action);
    expect(await (await app.status.GET(request("/api/moderation/status"))).json())
      .toEqual({ allowed: true, status: { status: "active" } });
  });

  it("returns a retryable failure when a signed visitor's moderation state cannot be read", async () => {
    await restrict("ban");
    vi.stubEnv("NODE_ENV", "production");
    const response = await app.status.GET(request("/api/moderation/status"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "moderation_unavailable" });
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

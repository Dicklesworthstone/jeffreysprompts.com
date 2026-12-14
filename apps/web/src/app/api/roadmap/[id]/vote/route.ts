import { NextResponse, type NextRequest } from "next/server";
import { roadmapRepository } from "@/lib/roadmap/roadmap-repository";
import { withRoadmapStorage } from "@/lib/roadmap/route-helpers";
import { getOrCreateUserId, withUserId } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import {
  checkMultipleLimits,
  createRateLimiter,
  getAnonymousVoteFingerprint,
  getTrustedClientIp,
  type RateLimitResult,
} from "@/lib/rate-limit";

const roadmapVoteRateLimiter = createRateLimiter({
  name: "roadmap-vote",
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 20,
});

function rateLimitResponse(result: RateLimitResult) {
  return NextResponse.json(
    {
      error: result.backendUnavailable
        ? "Voting is temporarily unavailable. Please try again later."
        : "Too many vote requests. Please try again later.",
    },
    {
      status: result.backendUnavailable ? 503 : 429,
      headers: {
        "Retry-After": String(result.retryAfterSeconds),
        "Cache-Control": "no-store",
      },
    }
  );
}

async function checkIpVoteLimit(request: NextRequest) {
  // This is a shared network request budget, not a vote ownership check.
  // Apply it before issuing identities so rotating cookies and User-Agent
  // values cannot reset the budget. POST and DELETE share the same window.
  const result = await roadmapVoteRateLimiter.check(`ip:${getTrustedClientIp(request)}`);
  return result.allowed ? null : rateLimitResponse(result);
}

/**
 * POST /api/roadmap/[id]/vote
 *
 * Vote for a feature request.
 *
 * Uses the signed anonymous user cookie to identify the voter.
 */
export const POST = withRoadmapStorage(withUserId(async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  const ipLimitResponse = await checkIpVoteLimit(request);
  if (ipLimitResponse) return ipLimitResponse;

  const { userId, cookie } = getOrCreateUserId(request);
  const clientFingerprint = getAnonymousVoteFingerprint(request);
  const voteRateLimit = await checkMultipleLimits([
    { limiter: roadmapVoteRateLimiter, key: `user:${userId}` },
    { limiter: roadmapVoteRateLimiter, key: `client:${clientFingerprint}` },
  ]);
  if (!voteRateLimit.allowed) {
    const response = rateLimitResponse(voteRateLimit);
    if (cookie) {
      response.cookies.set(cookie.name, cookie.value, cookie.options);
    }
    return response;
  }

  const moderationResponse = await checkCommunityWriteAccess(userId);
  if (moderationResponse) return moderationResponse;

  const result = await roadmapRepository.vote(id, userId, clientFingerprint);
  if (result.error === "Feature not found") {
    return NextResponse.json({ error: "not_found", message: result.error }, { status: 404 });
  }

  if (!result.success) {
    return NextResponse.json(
      { error: "vote_failed", message: result.error },
      { status: 400 }
    );
  }

  const response = NextResponse.json({
    success: true,
    voteCount: result.voteCount,
  });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
}));

/**
 * DELETE /api/roadmap/[id]/vote
 *
 * Remove vote from a feature request.
 *
 * Uses the signed anonymous user cookie to identify the voter.
 */
export const DELETE = withRoadmapStorage(withUserId(async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  const ipLimitResponse = await checkIpVoteLimit(request);
  if (ipLimitResponse) return ipLimitResponse;

  const { userId, cookie } = getOrCreateUserId(request);
  const clientFingerprint = getAnonymousVoteFingerprint(request);
  const voteRateLimit = await checkMultipleLimits([
    { limiter: roadmapVoteRateLimiter, key: `user:${userId}` },
    { limiter: roadmapVoteRateLimiter, key: `client:${clientFingerprint}` },
  ]);
  if (!voteRateLimit.allowed) {
    const response = rateLimitResponse(voteRateLimit);
    if (cookie) {
      response.cookies.set(cookie.name, cookie.value, cookie.options);
    }
    return response;
  }

  const result = await roadmapRepository.unvote(id, userId);
  if (result.error === "Feature not found") {
    return NextResponse.json({ error: "not_found", message: result.error }, { status: 404 });
  }

  if (!result.success) {
    const status = result.error === "Feature not found" ? 404 : 400;
    return NextResponse.json(
      { error: "unvote_failed", message: result.error ?? "Unable to remove vote" },
      { status }
    );
  }

  const response = NextResponse.json({
    success: true,
    voteCount: result.voteCount,
  });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
}));

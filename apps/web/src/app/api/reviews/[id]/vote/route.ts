import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getReviewById, voteReview, getVote, ReviewVoteConflictError } from "@/lib/reviews/review-repository";
import { reviewRateLimitResponse, withReviewStore } from "@/lib/reviews/review-http";
import { getOrCreateUserId, getUserIdFromRequest } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import { createRateLimiter, getTrustedClientIp, getAnonymousVoteFingerprint } from "@/lib/rate-limit";

const reviewVoteRateLimiter = createRateLimiter({
  name: "review-vote",
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 30,
});

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/reviews/[id]/vote
 *
 * Returns the current user's vote on a review
 */
export const GET = withReviewStore(async function GET(request: NextRequest, context: RouteParams) {
  const { id: reviewId } = await context.params;
  const userId = getUserIdFromRequest(request);

  if (!reviewId) {
    return NextResponse.json({ error: "Review ID is required." }, { status: 400 });
  }

  const review = await getReviewById(reviewId);

  if (!review) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  const vote = userId ? await getVote({ reviewId, visitorId: userId }) : null;

  return NextResponse.json({
    reviewId,
    vote: vote ? { isHelpful: vote.isHelpful } : null,
  });
});

/**
 * POST /api/reviews/[id]/vote
 *
 * Vote on a review as helpful or not helpful
 *
 * Body:
 * - isHelpful: boolean
 */
export const POST = withReviewStore(async function POST(request: NextRequest, context: RouteParams) {
  // Admit the IP before issuing identities or allocating per-user buckets.
  // Otherwise rejected cookie resets can evict this IP's active local quota.
  const ipLimitResponse = reviewRateLimitResponse(
    await reviewVoteRateLimiter.check(`ip:${getTrustedClientIp(request)}`),
    "Too many vote requests. Please try again later."
  );
  if (ipLimitResponse) return ipLimitResponse;

  const { id: reviewId } = await context.params;

  if (!reviewId) {
    return NextResponse.json({ error: "Review ID is required." }, { status: 400 });
  }

  const review = await getReviewById(reviewId);

  if (!review) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  if (review.reported) {
    return NextResponse.json({ error: "Cannot vote on this review." }, { status: 400 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (typeof payload.isHelpful !== "boolean") {
    return NextResponse.json({ error: "isHelpful (boolean) is required." }, { status: 400 });
  }

  const { userId, cookie } = getOrCreateUserId(request);

  const userLimitResponse = reviewRateLimitResponse(
    await reviewVoteRateLimiter.check(`user:${userId}`),
    "Too many vote requests. Please try again later."
  );
  if (userLimitResponse) {
    if (cookie) {
      userLimitResponse.cookies.set(cookie.name, cookie.value, cookie.options);
    }
    return userLimitResponse;
  }

  // Prevent self-voting
  if (review.userId === userId) {
    return NextResponse.json({ error: "You cannot vote on your own review." }, { status: 400 });
  }

  const moderationResponse = await checkCommunityWriteAccess(userId);
  if (moderationResponse) return moderationResponse;

  let result: Awaited<ReturnType<typeof voteReview>>;
  try {
    result = await voteReview({
      reviewId,
      visitorId: userId,
      isHelpful: payload.isHelpful,
      clientFingerprint: getAnonymousVoteFingerprint(request),
    });
  } catch (error) {
    if (error instanceof ReviewVoteConflictError) {
      return NextResponse.json({ error: error.message, code: "already_voted" }, { status: 409 });
    }
    throw error;
  }

  if (!result) {
    return NextResponse.json({ error: "Review changed. Please reload and try again." }, { status: 409 });
  }

  const response = NextResponse.json({
    success: true,
    review: result.review,
    vote: result.vote,
  });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
});

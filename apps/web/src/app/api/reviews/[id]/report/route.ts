import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getReviewById, reportReview } from "@/lib/reviews/review-repository";
import { reviewRateLimitResponse, withReviewStore } from "@/lib/reviews/review-http";
import { getOrCreateUserId } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

const reviewReportRateLimiter = createRateLimiter({
  name: "review-report",
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 10,
});

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/reviews/[id]/report
 *
 * Report a review for moderation
 *
 * Body:
 * - reason?: string (optional reason for reporting)
 */
export const POST = withReviewStore(async function POST(request: NextRequest, context: RouteParams) {
  // Reject exhausted IPs before fresh identities can fill the bounded local
  // limiter and evict the very IP bucket that is blocking their requests.
  const ipLimitResponse = reviewRateLimitResponse(
    await reviewReportRateLimiter.check(`ip:${getTrustedClientIp(request)}`),
    "Too many report requests. Please try again later."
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
    return NextResponse.json({ error: "Review already reported." }, { status: 400 });
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    // Reason is optional, so empty body is fine
  }

  const reason = typeof payload.reason === "string" ? payload.reason.trim() : undefined;
  const { userId, cookie } = getOrCreateUserId(request);

  const userLimitResponse = reviewRateLimitResponse(
    await reviewReportRateLimiter.check(`user:${userId}`),
    "Too many report requests. Please try again later."
  );
  if (userLimitResponse) {
    if (cookie) {
      userLimitResponse.cookies.set(cookie.name, cookie.value, cookie.options);
    }
    return userLimitResponse;
  }

  // Prevent self-reporting
  if (review.userId === userId) {
    return NextResponse.json({ error: "You cannot report your own review." }, { status: 400 });
  }

  const moderationResponse = await checkCommunityWriteAccess(userId);
  if (moderationResponse) return moderationResponse;

  const success = await reportReview({
    reviewId,
    reporterId: userId,
    reason,
  });

  if (!success) {
    return NextResponse.json({ error: "Review changed. Please reload and try again." }, { status: 409 });
  }

  const response = NextResponse.json({
    success: true,
    message: "Thank you for your report. Our team will review it shortly.",
  });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
});

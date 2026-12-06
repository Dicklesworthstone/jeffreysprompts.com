import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  getReviewById,
  deleteReview,
  updateReview,
  getReviewSummary,
  REVIEW_MAX_LENGTH,
} from "@/lib/reviews/review-repository";
import { checkReviewWriteQuota, withReviewStore } from "@/lib/reviews/review-http";
import { getUserIdFromRequest } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/reviews/[id]
 *
 * Returns a single review by ID
 */
export const GET = withReviewStore(async function GET(request: NextRequest, context: RouteParams) {
  const { id: reviewId } = await context.params;

  if (!reviewId) {
    return NextResponse.json({ error: "Review ID is required." }, { status: 400 });
  }

  const review = await getReviewById(reviewId);

  if (!review) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  if (review.reported) {
    return NextResponse.json({ error: "Review not available." }, { status: 404 });
  }

  return NextResponse.json({ review });
});

/**
 * DELETE /api/reviews/[id]
 *
 * Deletes a review (only by the author)
 */
export const DELETE = withReviewStore(async function DELETE(request: NextRequest, context: RouteParams) {
  const quotaResponse = await checkReviewWriteQuota(request);
  if (quotaResponse) return quotaResponse;

  const { id: reviewId } = await context.params;
  const userId = getUserIdFromRequest(request);

  if (!reviewId) {
    return NextResponse.json({ error: "Review ID is required." }, { status: 400 });
  }

  if (!userId) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  const review = await getReviewById(reviewId);

  if (!review || review.userId !== userId) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  const success = await deleteReview({ reviewId, userId });

  if (!success) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  return NextResponse.json({
    success: true,
    summary: await getReviewSummary({
      contentType: review.contentType,
      contentId: review.contentId,
    }),
  });
});

/**
 * PUT /api/reviews/[id]
 *
 * Updates a review (only by the author)
 *
 * Body:
 * - content?: string (new review text)
 * - rating?: "up" | "down" (new rating)
 */
export const PUT = withReviewStore(async function PUT(request: NextRequest, context: RouteParams) {
  const quotaResponse = await checkReviewWriteQuota(request);
  if (quotaResponse) return quotaResponse;

  const { id: reviewId } = await context.params;
  const userId = getUserIdFromRequest(request);

  if (!reviewId) {
    return NextResponse.json({ error: "Review ID is required." }, { status: 400 });
  }

  if (!userId) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  const review = await getReviewById(reviewId);

  if (!review || review.userId !== userId) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const newContent = typeof payload.content === "string" ? payload.content.trim() : undefined;
  const newRating = typeof payload.rating === "string" ? payload.rating.trim() : undefined;

  if (newContent !== undefined) {
    if (newContent.length < 10) {
      return NextResponse.json(
        { error: "Review content must be at least 10 characters." },
        { status: 400 }
      );
    }
    if (newContent.length > REVIEW_MAX_LENGTH) {
      return NextResponse.json(
        { error: `Review content exceeds maximum length of ${REVIEW_MAX_LENGTH} characters.` },
        { status: 400 }
      );
    }
  }

  if (newRating !== undefined && newRating !== "up" && newRating !== "down") {
    return NextResponse.json({ error: "Invalid rating value. Must be 'up' or 'down'." }, { status: 400 });
  }

  const moderationResponse = await checkCommunityWriteAccess(userId);
  if (moderationResponse) return moderationResponse;

  // Patch only submitted fields. The repository checks ownership and existence
  // atomically, preserving concurrent votes, reports and disjoint edits.
  const result = await updateReview({
    reviewId, userId,
    ...(newRating === undefined ? {} : { rating: newRating as "up" | "down" }),
    ...(newContent === undefined ? {} : { content: newContent }),
  });

  if (!result) {
    return NextResponse.json({ error: "Review not found." }, { status: 404 });
  }

  return NextResponse.json({
    success: true,
    review: result.review,
    summary: result.summary,
  });
});

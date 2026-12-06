import { NextResponse, type NextRequest } from "next/server";
import { checkAdminPermission, PERMISSIONS } from "@/lib/admin/permissions";
import { listReportedReviews } from "@/lib/reviews/review-repository";
import { withReviewStore } from "@/lib/reviews/review-http";

function positiveInteger(value: string | null, fallback: number): number | null {
  if (value === null) return fallback;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** A bounded global queue of written reviews awaiting an operator's decision. */
export const GET = withReviewStore(async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.view_reported");
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.reason ?? "forbidden" },
      { status: auth.reason === "unauthorized" ? 401 : 403 }
    );
  }

  const page = positiveInteger(request.nextUrl.searchParams.get("page"), 1);
  const limit = positiveInteger(request.nextUrl.searchParams.get("limit"), 20);
  if (page === null || limit === null || limit > 50 || !Number.isSafeInteger(page * limit)) {
    return NextResponse.json(
      { error: "invalid_pagination", message: "Page must be positive and limit must be between 1 and 50." },
      { status: 400 }
    );
  }

  const result = await listReportedReviews({ limit, offset: (page - 1) * limit });
  const canViewUser = PERMISSIONS["users.view"].includes(auth.role);
  return NextResponse.json({
    success: true,
    reviews: result.reviews.map(review => ({
      id: review.id, contentType: review.contentType, contentId: review.contentId,
      ...(canViewUser ? { userId: review.userId } : {}),
      displayName: review.displayName, rating: review.rating, content: review.content,
      createdAt: review.createdAt, updatedAt: review.updatedAt,
      helpfulCount: review.helpfulCount, notHelpfulCount: review.notHelpfulCount,
      report: { reason: review.reportInfo.reason ?? null, createdAt: review.reportInfo.createdAt },
    })),
    pagination: { page, limit, total: result.total, totalPages: Math.ceil(result.total / limit) },
    permissions: {
      canViewUser,
      canRestore: PERMISSIONS["content.moderate"].includes(auth.role),
      canRemove: PERMISSIONS["content.delete"].includes(auth.role),
    },
  });
});

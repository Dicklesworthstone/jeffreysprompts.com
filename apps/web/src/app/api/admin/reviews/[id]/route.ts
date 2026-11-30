import { NextResponse, type NextRequest } from "next/server";
import { checkAdminPermission } from "@/lib/admin/permissions";
import { moderateReview } from "@/lib/reviews/review-repository";
import { withReviewStore } from "@/lib/reviews/review-http";

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

/** Resolve the exact reported review shown to an authorized operator. */
export const PATCH = withReviewStore(async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const access = checkAdminPermission(request, "content.view_reported");
  if (!access.ok) {
    return NextResponse.json(
      { error: access.reason ?? "forbidden" },
      { status: access.reason === "unauthorized" ? 401 : 403 }
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json", message: "Invalid JSON body." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !("action" in payload) || (payload.action !== "restore" && payload.action !== "remove") ||
      !("expectedUpdatedAt" in payload) || !isTimestamp(payload.expectedUpdatedAt) ||
      !("expectedReportedAt" in payload) || !isTimestamp(payload.expectedReportedAt)) {
    return NextResponse.json(
      { error: "invalid_request", message: "Choose restore or remove and provide the timestamps from the review queue." },
      { status: 400 }
    );
  }

  const auth = checkAdminPermission(request,
    payload.action === "restore" ? "content.moderate" : "content.delete"
  );
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.reason ?? "forbidden" },
      { status: auth.reason === "unauthorized" ? 401 : 403 }
    );
  }

  const { id: reviewId } = await context.params;
  const result = await moderateReview({
    reviewId, action: payload.action,
    expectedUpdatedAt: payload.expectedUpdatedAt,
    expectedReportedAt: payload.expectedReportedAt,
  });
  if (result === "not_found") {
    return NextResponse.json(
      { error: "not_found", message: "This review no longer exists. Refresh the queue." },
      { status: 404 }
    );
  }
  if (result === "conflict") {
    return NextResponse.json(
      { error: "review_changed", message: "This review changed. Refresh the queue before applying an action." },
      { status: 409 }
    );
  }
  return NextResponse.json({ success: true, action: payload.action, reviewId });
});

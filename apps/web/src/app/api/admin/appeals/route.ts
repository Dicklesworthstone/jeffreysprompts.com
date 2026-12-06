import { NextRequest, NextResponse } from "next/server";
import { checkAdminPermission, PERMISSIONS } from "@/lib/admin/permissions";
import { createAppealRepository, type AppealQuery } from "@/lib/moderation/appeal-repository";
import { withAppealStore } from "@/lib/moderation/appeal-http";
import { getModerationReasonLabel, getActionTypeLabel } from "@/lib/moderation/action-store";
import { getModerationAction, ModerationStoreUnavailableError } from "@/lib/moderation/action-repository";

/** A consistent queue page and stats, without reading every private explanation. */
export const GET = withAppealStore(async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return NextResponse.json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const params = request.nextUrl.searchParams;
  const parsedPage = Number.parseInt(params.get("page") ?? "1", 10);
  const parsedLimit = Number.parseInt(params.get("limit") ?? "20", 10);
  const result = await createAppealRepository().query({
    status: (params.get("status") ?? "pending") as AppealQuery["status"],
    sort: (params.get("sort") ?? "deadline") as AppealQuery["sort"],
    page: Number.isFinite(parsedPage) ? Math.min(1000000, Math.max(1, parsedPage)) : 1,
    limit: Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20,
  });
  const now = Date.now();
  const appeals = await Promise.all(result.appeals.map(async appeal => {
    const action = await getModerationAction(appeal.actionId);
    if (action && action.userId !== appeal.userId) throw new ModerationStoreUnavailableError();
    return {
      id: appeal.id, actionId: appeal.actionId, userId: appeal.userId,
      userEmail: appeal.userEmail, userName: appeal.userName, explanation: appeal.explanation,
      status: appeal.status, submittedAt: appeal.submittedAt, deadlineAt: appeal.deadlineAt,
      reviewedAt: appeal.reviewedAt, reviewedBy: appeal.reviewedBy, adminResponse: appeal.adminResponse,
      approvalPending: appeal.approvalPending,
      isOverdue: (appeal.status === "pending" || appeal.status === "under_review") && now > Date.parse(appeal.deadlineAt),
      action: action ? {
        id: action.id, userId: action.userId, actionType: action.actionType, actionTypeLabel: getActionTypeLabel(action.actionType),
        reason: action.reason, reasonLabel: getModerationReasonLabel(action.reason), details: action.details, createdAt: action.createdAt,
      } : null,
    };
  }));
  return NextResponse.json({
    appeals, pagination: result.pagination,
    permissions: { canReverseAction: PERMISSIONS["users.suspend"].includes(auth.role) },
    stats: {
      total: result.stats.total, pending: result.stats.pending, underReview: result.stats.underReview,
      approved: result.stats.approved, denied: result.stats.denied, overdue: result.stats.overdueCount,
    },
  });
});

import { NextRequest, NextResponse } from "next/server";
import { checkAdminPermission, PERMISSIONS } from "@/lib/admin/permissions";
import { createAppealRepository, appealDecisionSchema } from "@/lib/moderation/appeal-repository";
import { withAppealStore } from "@/lib/moderation/appeal-http";
import { getModerationReasonLabel, getActionTypeLabel } from "@/lib/moderation/action-store";
import { getModerationAction, ModerationStoreUnavailableError } from "@/lib/moderation/action-repository";

interface Context { params: Promise<{ id: string }> }

/** Authenticated inspection of a durable appeal and its original action. */
export const GET = withAppealStore(async function GET(request: NextRequest, context: Context) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return NextResponse.json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const appeal = await createAppealRepository().get((await context.params).id);
  if (!appeal) return NextResponse.json({ error: "Appeal not found." }, { status: 404 });
  const action = await getModerationAction(appeal.actionId);
  if (action && action.userId !== appeal.userId) throw new ModerationStoreUnavailableError();
  return NextResponse.json({
    permissions: { canReverseAction: PERMISSIONS["users.suspend"].includes(auth.role) },
    appeal: {
      id: appeal.id, actionId: appeal.actionId, userId: appeal.userId,
      userEmail: appeal.userEmail, userName: appeal.userName, explanation: appeal.explanation,
      status: appeal.status, submittedAt: appeal.submittedAt, deadlineAt: appeal.deadlineAt,
      reviewedAt: appeal.reviewedAt, reviewedBy: appeal.reviewedBy, adminResponse: appeal.adminResponse,
      approvalPending: appeal.approvalPending,
      isOverdue: (appeal.status === "pending" || appeal.status === "under_review") && Date.now() > Date.parse(appeal.deadlineAt),
    },
    action: action ? {
      id: action.id, userId: action.userId, actionType: action.actionType, actionTypeLabel: getActionTypeLabel(action.actionType),
      reason: action.reason, reasonLabel: getModerationReasonLabel(action.reason), details: action.details,
      internalNotes: action.internalNotes, startsAt: action.startsAt, endsAt: action.endsAt,
      performedBy: action.performedBy, createdAt: action.createdAt, reversedAt: action.reversedAt,
    } : null,
  });
});

/** Decide an appeal or resume its previously saved approval after an outage. */
export const PATCH = withAppealStore(async function PATCH(request: NextRequest, context: Context) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return NextResponse.json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const parsed = appealDecisionSchema.safeParse(await request.json());
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid appeal decision." }, { status: 400 });
  const decision = parsed.data;
  if ("resumeApproval" in decision || (decision.status === "approved" && decision.reverseAction)) {
    const restrictionAuth = checkAdminPermission(request, "users.suspend");
    if (!restrictionAuth.ok) return NextResponse.json({ error: restrictionAuth.reason ?? "forbidden" }, { status: restrictionAuth.reason === "unauthorized" ? 401 : 403 });
  }
  const result = await createAppealRepository().review({
    appealId: (await context.params).id, reviewedBy: auth.role, decision,
  });
  if (!result) return NextResponse.json({ error: "Appeal not found." }, { status: 404 });
  const { appeal, actionReversed } = result;
  return NextResponse.json({
    success: true,
    appeal: {
      id: appeal.id, status: appeal.status, reviewedAt: appeal.reviewedAt,
      reviewedBy: appeal.reviewedBy, adminResponse: appeal.adminResponse, approvalPending: appeal.approvalPending,
    },
    actionReversed,
    message: appeal.status === "under_review" ? "Appeal marked for review." : "Appeal has been " + appeal.status + ".",
  });
});

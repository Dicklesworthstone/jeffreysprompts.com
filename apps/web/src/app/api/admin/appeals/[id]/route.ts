import { NextRequest, NextResponse } from "next/server";
import { checkAdminPermission, PERMISSIONS } from "@/lib/admin/permissions";
import {
  getAppeal,
  updateAppealStatus,
  beginAppealReview,
  type AppealStatus,
} from "@/lib/moderation/appeal-store";
import {
  getModerationReasonLabel,
  getActionTypeLabel,
} from "@/lib/moderation/action-store";
import {
  getModerationAction,
  reverseModerationAction,
  ModerationStoreUnavailableError,
  ModerationInputError,
  ModerationConflictError,
  ModerationCapacityError,
} from "@/lib/moderation/action-repository";

const ADMIN_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", ADMIN_HEADERS["Cache-Control"]);
  return response;
}

function moderationFailure(error: unknown) {
  if (error instanceof ModerationStoreUnavailableError || error instanceof ModerationInputError) {
    return adminJson({ error: "Moderation is temporarily unavailable. The appeal has not been finalized." }, {
      status: 503, headers: { "Retry-After": "5" },
    });
  }
  if (error instanceof ModerationConflictError || error instanceof ModerationCapacityError) {
    return adminJson({ error: error.message }, { status: 409 });
  }
  throw error;
}

/**
 * GET /api/admin/appeals/[id]
 * Get a specific appeal with full details.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) {
    const status = auth.reason === "unauthorized" ? 401 : 403;
    return adminJson(
      { error: auth.reason ?? "forbidden" },
      { status }
    );
  }

  const { id } = await context.params;
  const appeal = getAppeal(id);

  if (!appeal) {
    return adminJson({ error: "Appeal not found." }, { status: 404 });
  }

  let action;
  try { action = await getModerationAction(appeal.actionId); }
  catch (error) { return moderationFailure(error); }
  if (action && action.userId !== appeal.userId) {
    return moderationFailure(new ModerationStoreUnavailableError());
  }
  const now = Date.now();
  const deadline = new Date(appeal.deadlineAt).getTime();
  const isOverdue = (appeal.status === "pending" || appeal.status === "under_review") && now > deadline;

  return adminJson({
    permissions: { canReverseAction: PERMISSIONS["users.suspend"].includes(auth.role) },
    appeal: {
      id: appeal.id,
      actionId: appeal.actionId,
      userId: appeal.userId,
      userEmail: appeal.userEmail,
      userName: appeal.userName,
      explanation: appeal.explanation,
      status: appeal.status,
      submittedAt: appeal.submittedAt,
      deadlineAt: appeal.deadlineAt,
      reviewedAt: appeal.reviewedAt,
      reviewedBy: appeal.reviewedBy,
      adminResponse: appeal.adminResponse,
      isOverdue,
    },
    action: action
      ? {
          id: action.id,
          userId: action.userId,
          actionType: action.actionType,
          actionTypeLabel: getActionTypeLabel(action.actionType),
          reason: action.reason,
          reasonLabel: getModerationReasonLabel(action.reason),
          details: action.details,
          internalNotes: action.internalNotes,
          startsAt: action.startsAt,
          endsAt: action.endsAt,
          performedBy: action.performedBy,
          createdAt: action.createdAt,
          reversedAt: action.reversedAt,
        }
      : null,
  });
}

/**
 * PATCH /api/admin/appeals/[id]
 * Update appeal status (approve, deny, mark under review).
 *
 * Body:
 * - status: "under_review" | "approved" | "denied"
 * - adminResponse: string (required for approved/denied)
 * - reverseAction: boolean (optional, if approved and we should reverse the moderation action)
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) {
    const status = auth.reason === "unauthorized" ? 401 : 403;
    return adminJson(
      { error: auth.reason ?? "forbidden" },
      { status }
    );
  }

  const { id } = await context.params;
  const appeal = getAppeal(id);

  if (!appeal) {
    return adminJson({ error: "Appeal not found." }, { status: 404 });
  }

  let payload: {
    status?: string;
    adminResponse?: string;
    reverseAction?: boolean;
  };

  try {
    payload = await request.json();
  } catch {
    return adminJson({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return adminJson({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (payload.reverseAction !== undefined && typeof payload.reverseAction !== "boolean") {
    return adminJson({ error: "reverseAction must be a boolean." }, { status: 400 });
  }

  const newStatus = payload.status as AppealStatus;
  const adminResponse = typeof payload.adminResponse === "string" ? payload.adminResponse.trim() : "";
  const reverseAction = payload.reverseAction === true;

  // Validate status
  const validStatuses: AppealStatus[] = ["under_review", "approved", "denied"];
  if (!newStatus || !validStatuses.includes(newStatus)) {
    return adminJson(
      { error: `Status must be one of: ${validStatuses.join(", ")}` },
      { status: 400 }
    );
  }

  if (adminResponse.length > 2000) {
    return adminJson({ error: "Admin response must be 2000 characters or fewer." }, { status: 400 });
  }
  if (reverseAction && newStatus !== "approved") {
    return adminJson({ error: "Only an approved appeal can reverse an action." }, { status: 400 });
  }

  if (newStatus === "approved" && reverseAction) {
    const restrictionAuth = checkAdminPermission(request, "users.suspend");
    if (!restrictionAuth.ok) {
      return adminJson({ error: restrictionAuth.reason ?? "forbidden" }, {
        status: restrictionAuth.reason === "unauthorized" ? 401 : 403,
      });
    }
  }

  // Require admin response for final decisions
  if ((newStatus === "approved" || newStatus === "denied") && !adminResponse) {
    return adminJson(
      { error: "Admin response is required for final decisions." },
      { status: 400 }
    );
  }

  // Can't change already-decided appeals
  if (appeal.status === "approved" || appeal.status === "denied") {
    return adminJson(
      { error: "This appeal has already been decided and cannot be modified." },
      { status: 400 }
    );
  }

  // Only one review may await a durable reversal at a time. Keep the appeal
  // undecided when storage fails so the administrator can safely retry.
  const release = beginAppealReview(id);
  if (!release) {
    return adminJson({ error: "This appeal is being reviewed. Refresh and try again." }, { status: 409 });
  }

  try {
    const reviewerId = auth.role;
    let actionReversed = false;
    if (newStatus === "approved" && reverseAction) {
      const action = await getModerationAction(appeal.actionId);
      if (!action || action.userId !== appeal.userId) {
        return adminJson({ error: "The moderation action does not match this appeal. No decision was saved." }, { status: 409 });
      }
      const reversed = await reverseModerationAction({
        actionId: action.id,
        userId: appeal.userId,
        reversedBy: `appeal:${reviewerId}`,
        reason: `Appeal approved: ${adminResponse}`,
      });
      if (!reversed?.reversedAt) return moderationFailure(new ModerationStoreUnavailableError());
      actionReversed = true;
    }

    // Save approval only after the durable action has confirmed its reversal.
    const updated = updateAppealStatus({
      appealId: id,
      status: newStatus,
      reviewedBy: reviewerId,
      adminResponse: adminResponse || null,
    });
    if (!updated) return adminJson({ error: "Failed to update appeal." }, { status: 500 });

    return adminJson({
      success: true,
      appeal: {
        id: updated.id,
        status: updated.status,
        reviewedAt: updated.reviewedAt,
        reviewedBy: updated.reviewedBy,
        adminResponse: updated.adminResponse,
      },
      actionReversed,
      message: `Appeal has been ${newStatus === "under_review" ? "marked for review" : newStatus}.`,
    });
  } catch (error) {
    return moderationFailure(error);
  } finally {
    release();
  }
}

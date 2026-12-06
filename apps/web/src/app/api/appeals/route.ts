import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { timingSafeEqual } from "crypto";
import {
  createAppeal,
  canAppealAction,
  getAppeal,
} from "@/lib/moderation/appeal-store";
import {
  getModerationAction,
  ModerationInputError,
  ModerationStoreUnavailableError,
} from "@/lib/moderation/action-repository";
import { checkContentForSpam } from "@/lib/moderation/spam-check";
import { getUserIdFromRequest, withUserId } from "@/lib/user-id";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

const appealRateLimiter = createRateLimiter({
  name: "appeals",
  windowMs: 60 * 60 * 1000, // 1 hour
  maxRequests: 5,
});

/** Constant-time token comparison to prevent timing attacks */
function safeTokenEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    timingSafeEqual(aBuf, aBuf); // constant-time even on length mismatch
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EXPLANATION_LENGTH = 2000;
function appealJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  return response;
}
function unavailable() {
  return appealJson({ error: "Moderation is temporarily unavailable. Please try again later." }, {
    status: 503, headers: { "Retry-After": "5" },
  });
}
const MIN_EXPLANATION_LENGTH = 50;

/**
 * POST /api/appeals
 * Submit a new moderation appeal.
 *
 * Body:
 * - actionId: string - The moderation action being appealed
 * - userId: string (optional legacy field, must match the signed visitor cookie)
 * - userEmail: string - The user's email
 * - userName: string (optional) - The user's display name
 * - explanation: string - Why the user is appealing (50-2000 chars)
 */
export const POST = withUserId(async function POST(request: NextRequest) {
  const clientIp = getTrustedClientIp(request);
  const rateLimit = await appealRateLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return appealJson(
      { error: "Too many requests", message: "You have exceeded the maximum number of appeals." },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
    );
  }

  let payload: {
    actionId?: string;
    userId?: string;
    userEmail?: string;
    userName?: string;
    explanation?: string;
    company?: string; // honeypot
  };

  try {
    payload = await request.json();
  } catch {
    return appealJson({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return appealJson({ error: "Invalid JSON body." }, { status: 400 });
  }

  const actionId = typeof payload.actionId === "string" ? payload.actionId.trim() : "";
  const userId = typeof payload.userId === "string" ? payload.userId.trim() : "";
  const userEmail = typeof payload.userEmail === "string" ? payload.userEmail.trim().toLowerCase() : "";
  const userName = typeof payload.userName === "string" ? payload.userName.trim() : "";
  const explanation = typeof payload.explanation === "string" ? payload.explanation.trim() : "";
  const honeypot = typeof payload.company === "string" ? payload.company.trim() : undefined;

  // Honeypot check
  if (honeypot) {
    return appealJson({ error: "Spam detected." }, { status: 400 });
  }

  // Validate required fields
  if (!actionId || !userEmail || !explanation) {
    return appealJson({ error: "Missing required fields." }, { status: 400 });
  }

  if (userEmail.length > 254 || !EMAIL_REGEX.test(userEmail)) {
    return appealJson({ error: "Enter a valid email address." }, { status: 400 });
  }

  if (userName.length > 120) {
    return appealJson({ error: "Name must be 120 characters or fewer." }, { status: 400 });
  }

  if (explanation.length < MIN_EXPLANATION_LENGTH) {
    return appealJson(
      { error: `Explanation must be at least ${MIN_EXPLANATION_LENGTH} characters.` },
      { status: 400 }
    );
  }

  if (explanation.length > MAX_EXPLANATION_LENGTH) {
    return appealJson(
      { error: `Explanation must be ${MAX_EXPLANATION_LENGTH} characters or fewer.` },
      { status: 400 }
    );
  }

  // Authenticate before loading action details; submitted IDs are not proof
  // that the visitor owns a moderation action.
  const requesterUserId = getUserIdFromRequest(request);
  if (!requesterUserId) {
    return appealJson({ error: "Authentication required to submit an appeal." }, { status: 401 });
  }

  let action;
  try {
    action = await getModerationAction(actionId);
  } catch (error) {
    if (error instanceof ModerationInputError) return appealJson({ error: "Moderation action not found." }, { status: 404 });
    if (error instanceof ModerationStoreUnavailableError) return unavailable();
    throw error;
  }
  if (!action) {
    return appealJson({ error: "Moderation action not found." }, { status: 404 });
  }
  if (requesterUserId !== action.userId) {
    return appealJson({ error: "You cannot appeal this action." }, { status: 403 });
  }
  if (userId && userId !== requesterUserId) {
    return appealJson({ error: "User identity mismatch." }, { status: 403 });
  }

  if (action.reversedAt) {
    return appealJson({ error: "This moderation action has already been reversed." }, { status: 400 });
  }

  // Check if appeal is allowed
  const appealCheck = canAppealAction(actionId, action.createdAt);
  if (!appealCheck.canAppeal) {
    return appealJson(
      { error: appealCheck.reason ?? "Cannot appeal this action." },
      { status: 400 }
    );
  }

  // Check for spam
  const spamCheck = checkContentForSpam(explanation);
  if (spamCheck.isSpam) {
    return appealJson(
      {
        error: "Your explanation was flagged as potential spam. Please revise and try again.",
        reasons: spamCheck.reasons,
      },
      { status: 400 }
    );
  }

  // Create the appeal
  const result = createAppeal({
    actionId,
    actionCreatedAt: action.createdAt,
    userId: requesterUserId,
    userEmail,
    userName: userName || null,
    explanation,
  });

  if ("error" in result) {
    return appealJson({ error: result.error }, { status: 400 });
  }

  return appealJson({
    success: true,
    appeal: {
      id: result.id,
      accessToken: result.accessToken,
      actionId: result.actionId,
      status: result.status,
      submittedAt: result.submittedAt,
      deadlineAt: result.deadlineAt,
    },
    message: "Your appeal has been submitted and will be reviewed.",
  });
});

/**
 * GET /api/appeals
 * Get appeals for a user, or a specific appeal by ID.
 *
 * Query params:
 * - appealId: Get a specific appeal
 * - appealToken: Required access token for the appeal
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const appealId = searchParams.get("appealId")?.trim() ?? "";
  const appealToken = searchParams.get("appealToken")?.trim() ?? "";

  if (!appealId || !appealToken) {
    return appealJson(
      { error: "appealId and appealToken are required." },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const appeal = getAppeal(appealId);
  if (!appeal || !safeTokenEqual(appeal.accessToken, appealToken)) {
    return appealJson(
      { error: "Appeal not found." },
      { status: 404, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  let action;
  try {
    action = await getModerationAction(appeal.actionId);
  } catch (error) {
    if (error instanceof ModerationStoreUnavailableError || error instanceof ModerationInputError) return unavailable();
    throw error;
  }
  if (action && action.userId !== appeal.userId) return unavailable();

  return appealJson(
    {
      appeal: {
        id: appeal.id,
        actionId: appeal.actionId,
        status: appeal.status,
        explanation: appeal.explanation,
        submittedAt: appeal.submittedAt,
        deadlineAt: appeal.deadlineAt,
        reviewedAt: appeal.reviewedAt,
        adminResponse: appeal.adminResponse,
        action: action
          ? {
              actionType: action.actionType,
              reason: action.reason,
              details: action.details,
              createdAt: action.createdAt,
            }
          : null,
      },
    },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}

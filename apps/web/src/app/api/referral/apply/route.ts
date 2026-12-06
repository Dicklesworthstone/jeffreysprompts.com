import { NextRequest, NextResponse } from "next/server";
import {
  getReferralCodeByCode,
  REFERRAL_CONSTANTS,
} from "@/lib/referral/referral-store";
import { createSignedToken, getOrCreateUserId, parseSignedToken } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import { referralRepository } from "@/lib/referral/referral-repository";
import { withReferralStore } from "@/lib/referral/referral-rate-limit";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

// Count attempts independently of the replaceable anonymous/claim cookies.
const referralApplyRateLimiter = createRateLimiter({
  name: "referral-apply",
  windowMs: 60 * 60 * 1000,
  maxRequests: 10,
});

const REFERRAL_CLAIM_COOKIE_NAME = "jfp_referral_claim";
const REFERRAL_CLAIM_COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year

function getClaimedReferralCode(request: NextRequest): string | null {
  const cookie = request.cookies.get(REFERRAL_CLAIM_COOKIE_NAME)?.value;
  if (cookie) {
    return parseSignedToken(cookie, "referral-claim", (value) => value.trim().length > 0);
  }

  const header = request.headers.get("cookie");
  if (!header) {
    return null;
  }

  for (const rawPart of header.split(";")) {
    const part = rawPart.trim();
    if (!part.startsWith(`${REFERRAL_CLAIM_COOKIE_NAME}=`)) continue;
    const value = part.slice(REFERRAL_CLAIM_COOKIE_NAME.length + 1);
    return parseSignedToken(value, "referral-claim", (token) => token.trim().length > 0);
  }

  return null;
}

function setClaimedReferralCookie(response: NextResponse, code: string) {
  response.cookies.set(
    REFERRAL_CLAIM_COOKIE_NAME,
    createSignedToken(code, "referral-claim"),
    {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: REFERRAL_CLAIM_COOKIE_MAX_AGE,
    }
  );
}

/**
 * GET /api/referral/apply?code=XXXX
 *
 * Validate a referral code before applying it.
 *
 * Query params:
 * - code: Referral code to validate
 *
 * Response:
 * {
 *   valid: boolean;
 *   rewards: { ... };
 * }
 */
export const GET = withReferralStore(async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get("code")?.trim();
  if (!code) {
    return NextResponse.json(
      { success: false, error: "Referral code is required." },
      { status: 400 }
    );
  }

  const { userId, cookie } = getOrCreateUserId(request);
  type ValidationData =
    | {
        valid: false;
        message: string;
      }
    | {
        valid: true;
        rewards: {
          extendedTrialDays: number;
          discountPercent: number;
          message: string;
        };
      };

  const createValidationResponse = (data: ValidationData): NextResponse => {
    const response = NextResponse.json({
      success: true,
      data,
    });

    if (cookie) {
      response.cookies.set(cookie.name, cookie.value, cookie.options);
    }

    return response;
  };

  const referralCode = getReferralCodeByCode(code);
  if (!referralCode) {
    return createValidationResponse({
      valid: false,
      message: "Invalid referral code.",
    });
  }

  if (referralCode.userId === userId) {
    return createValidationResponse({
      valid: false,
      message: "You cannot use your own referral code.",
    });
  }

  if (getClaimedReferralCode(request) || await referralRepository.hasClaim(userId)) {
    return createValidationResponse({
      valid: false,
      message: "You have already used a referral code.",
    });
  }

  return createValidationResponse({
    valid: true,
    rewards: {
      extendedTrialDays: REFERRAL_CONSTANTS.REFEREE_EXTENDED_TRIAL_DAYS,
      discountPercent: REFERRAL_CONSTANTS.REFEREE_DISCOUNT_PERCENT,
      message: `You'll get a ${REFERRAL_CONSTANTS.REFEREE_EXTENDED_TRIAL_DAYS}-day trial or ${REFERRAL_CONSTANTS.REFEREE_DISCOUNT_PERCENT}% off your first month!`,
    },
  });
});

/**
 * POST /api/referral/apply
 *
 * Apply a referral code when signing up.
 *
 * Body:
 * {
 *   code: string;
 * }
 *
 * Uses the signed anonymous user cookie to identify the referee.
 *
 * Response:
 * {
 *   applied: boolean;
 *   rewards: { ... };
 * }
 */
export const POST = withReferralStore(async function POST(request: NextRequest) {
  const rateLimit = await referralApplyRateLimiter.check(getTrustedClientIp(request));
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        success: false,
        error: rateLimit.backendUnavailable
          ? "Referral applications are temporarily unavailable. Please try again shortly."
          : "Too many referral applications. Please try again later.",
      },
      {
        status: rateLimit.backendUnavailable ? 503 : 429,
        headers: {
          "Retry-After": String(rateLimit.retryAfterSeconds),
          "Cache-Control": "no-store",
        },
      }
    );
  }

  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON body." },
      { status: 400 }
    );
  }

  const code =
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "code" in payload &&
    typeof payload.code === "string"
      ? payload.code.trim()
      : undefined;

  if (!code) {
    return NextResponse.json(
      { success: false, error: "Referral code is required." },
      { status: 400 }
    );
  }

  const { userId: refereeId, cookie } = getOrCreateUserId(request);

  // Check if user already has a referral
  if (getClaimedReferralCode(request)) {
    return NextResponse.json(
      { success: false, error: "You have already used a referral code." },
      { status: 400 }
    );
  }

  const moderationResponse = await checkCommunityWriteAccess(refereeId);
  if (moderationResponse) return moderationResponse;

  const result = await referralRepository.apply({ code, refereeId });

  if ("error" in result) {
    return NextResponse.json(
      { success: false, error: result.error },
      { status: 400 }
    );
  }

  const response = NextResponse.json({
    success: true,
    data: {
      applied: true,
      referralId: result.id,
      rewards: {
        extendedTrialDays: REFERRAL_CONSTANTS.REFEREE_EXTENDED_TRIAL_DAYS,
        discountPercent: REFERRAL_CONSTANTS.REFEREE_DISCOUNT_PERCENT,
        message: `Referral code applied! You'll get a ${REFERRAL_CONSTANTS.REFEREE_EXTENDED_TRIAL_DAYS}-day trial or ${REFERRAL_CONSTANTS.REFEREE_DISCOUNT_PERCENT}% off your first month.`,
      },
      status: result.status,
      createdAt: result.createdAt,
    },
  });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }
  setClaimedReferralCookie(response, result.codeUsed);

  return response;
});

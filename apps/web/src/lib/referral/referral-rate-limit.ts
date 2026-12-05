import { NextResponse, type NextRequest } from "next/server";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";
import { withUserId } from "@/lib/user-id";
import { ReferralUnavailableError } from "./referral-repository";

export function withReferralStore<Args extends unknown[]>(handler: (...args: Args) => Promise<NextResponse>) {
  return withUserId(async (...args: Args) => {
    try {
      const response = await handler(...args);
      if (!response.headers.has("Cache-Control")) response.headers.set("Cache-Control", "private, no-store");
      return response;
    } catch (error) {
      if (!(error instanceof ReferralUnavailableError)) throw error;
      return NextResponse.json({ success: false, error: error.message }, {
        status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" },
      });
    }
  });
}

// Both code methods and the statistics endpoint can issue referral codes.
// Share their budget so changing routes or clearing cookies cannot reset it.
const referralCodeRateLimiter = createRateLimiter({
  name: "referral-code",
  windowMs: 60 * 60 * 1000,
  maxRequests: 20,
});

export async function checkReferralCodeQuota(request: NextRequest): Promise<NextResponse | null> {
  const result = await referralCodeRateLimiter.check(getTrustedClientIp(request));
  if (result.allowed) return null;

  return NextResponse.json(
    {
      success: false,
      error: result.backendUnavailable
        ? "Referral codes are temporarily unavailable. Please try again shortly."
        : "Too many referral code requests. Please try again later.",
    },
    {
      status: result.backendUnavailable ? 503 : 429,
      headers: {
        "Retry-After": String(result.retryAfterSeconds),
        "Cache-Control": "no-store",
      },
    }
  );
}

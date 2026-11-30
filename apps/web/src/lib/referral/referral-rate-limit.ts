import { NextResponse, type NextRequest } from "next/server";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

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

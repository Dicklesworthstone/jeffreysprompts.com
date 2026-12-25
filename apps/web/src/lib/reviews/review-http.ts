import { NextResponse, type NextRequest } from "next/server";
import { createRateLimiter, getTrustedClientIp, type RateLimitResult } from "@/lib/rate-limit";
import { withUserId } from "@/lib/user-id";
import { storageRefusal } from "@/lib/redis-command";
import { ReviewStoreUnavailableError } from "./review-repository";

// Submitting through POST and editing/deleting through the detail route share
// one write budget. Switching HTTP methods must not reset a client's quota.
const reviewWriteLimiter = createRateLimiter({
  name: "reviews",
  windowMs: 60 * 60 * 1000,
  maxRequests: 20,
});

export function reviewRateLimitResponse(result: RateLimitResult, message: string): NextResponse | null {
  if (result.backendUnavailable) throw new ReviewStoreUnavailableError();
  if (result.allowed) return null;
  return NextResponse.json(
    { error: message },
    { status: 429, headers: { "Retry-After": String(result.retryAfterSeconds) } }
  );
}

export async function checkReviewWriteQuota(request: NextRequest): Promise<NextResponse | null> {
  return reviewRateLimitResponse(
    await reviewWriteLimiter.check(getTrustedClientIp(request)),
    "Too many reviews. Please try again later."
  );
}

/** Reviews can be edited, deleted or hidden by reports at any time. */
export function withReviewStore<Args extends unknown[]>(
  handler: (...args: Args) => Promise<NextResponse>
): (...args: Args) => Promise<NextResponse> {
  return withUserId(async (...args) => {
    let response: NextResponse;
    try {
      response = await handler(...args);
    } catch (error) {
      if (!(error instanceof ReviewStoreUnavailableError)) throw error;
      response = NextResponse.json(
        storageRefusal(error.message),
        { status: 503, headers: { "Retry-After": "5" } }
      );
    }
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  });
}

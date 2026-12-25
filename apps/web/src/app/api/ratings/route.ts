import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  getRatingSummary,
  getUserRating,
  isRatingContentType,
  RatingStoreUnavailableError,
  RatingVoteConflictError,
  removeRating,
  submitRating,
} from "@/lib/ratings/rating-store";
import { createRateLimiter, getTrustedClientIp, getAnonymousVoteFingerprint } from "@/lib/rate-limit";
import { getOrCreateUserId, getUserIdFromRequest, withUserId } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import { storageRefusal } from "@/lib/redis-command";

const MAX_ID_LENGTH = 200;

const ratingRateLimiter = createRateLimiter({
  name: "ratings",
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 30,
});

function normalizeText(value: string) {
  return value.trim();
}

function unavailableResponse() {
  return NextResponse.json(
    storageRefusal(new RatingStoreUnavailableError().message),
    { status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" } }
  );
}

function mutationResponse(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

async function checkWriteQuota(request: NextRequest) {
  const clientIp = getTrustedClientIp(request);
  const rateLimit = await ratingRateLimiter.check(clientIp);
  if (rateLimit.backendUnavailable) return unavailableResponse();
  if (!rateLimit.allowed) {
    return mutationResponse(
      { error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }
  return null;
}

export const GET = withUserId(async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const contentType = normalizeText(searchParams.get("contentType") ?? "");
  const contentId = normalizeText(searchParams.get("contentId") ?? "");
  const userId = getUserIdFromRequest(request);

  if (!contentType || !contentId) {
    return NextResponse.json({ error: "contentType and contentId are required." }, { status: 400 });
  }

  if (!isRatingContentType(contentType)) {
    return NextResponse.json({ error: "Invalid content type." }, { status: 400 });
  }

  if (contentId.length > MAX_ID_LENGTH) {
    return NextResponse.json({ error: "Invalid content id." }, { status: 400 });
  }

  let summary;
  let userRating;
  try {
    [summary, userRating] = await Promise.all([
      getRatingSummary({ contentType, contentId }),
      userId ? getUserRating({ contentType, contentId, userId }) : null,
    ]);
  } catch (error) {
    if (error instanceof RatingStoreUnavailableError) return unavailableResponse();
    throw error;
  }

  // If a signed user ID cookie is present, the response includes user-specific data
  const cacheControl = userId
    ? "private, no-store"
    : "public, s-maxage=30, stale-while-revalidate=60";

  return NextResponse.json(
    {
      summary,
      userRating,
    },
    {
      headers: {
        "Cache-Control": cacheControl,
        Vary: "Cookie",
      },
    }
  );
});

export const POST = withUserId(async function POST(request: NextRequest) {
  const quotaResponse = await checkWriteQuota(request);
  if (quotaResponse) return quotaResponse;

  let payload: Record<string, unknown>;

  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const contentType = typeof payload.contentType === "string" ? normalizeText(payload.contentType) : "";
  const contentId = typeof payload.contentId === "string" ? normalizeText(payload.contentId) : "";
  const value = typeof payload.value === "string" ? normalizeText(payload.value) : "";

  if (!contentType || !contentId || !value) {
    return NextResponse.json(
      { error: "contentType, contentId, and value are required." },
      { status: 400 }
    );
  }

  if (!isRatingContentType(contentType)) {
    return NextResponse.json({ error: "Invalid content type." }, { status: 400 });
  }

  if (contentId.length > MAX_ID_LENGTH) {
    return NextResponse.json({ error: "Invalid identifiers." }, { status: 400 });
  }

  if (value !== "up" && value !== "down") {
    return NextResponse.json({ error: "Invalid rating value." }, { status: 400 });
  }

  const { userId, cookie } = getOrCreateUserId(request);
  const moderationResponse = await checkCommunityWriteAccess(userId);
  if (moderationResponse) return moderationResponse;

  let result;
  try {
    result = await submitRating({
      contentType, contentId, userId, value,
      clientFingerprint: getAnonymousVoteFingerprint(request),
    });
  } catch (error) {
    if (error instanceof RatingVoteConflictError) {
      return mutationResponse({ error: error.message, code: "already_voted" }, { status: 409 });
    }
    if (error instanceof RatingStoreUnavailableError) return unavailableResponse();
    throw error;
  }

  const response = NextResponse.json({
    success: true,
    rating: result.rating,
    summary: result.summary,
  }, { headers: { "Cache-Control": "no-store" } });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
});

/** Remove only the signed visitor's vote; repeating the request is harmless. */
export const DELETE = withUserId(async function DELETE(request: NextRequest) {
  const quotaResponse = await checkWriteQuota(request);
  if (quotaResponse) return quotaResponse;

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return mutationResponse({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return mutationResponse({ error: "Invalid JSON body." }, { status: 400 });
  }

  const contentType = typeof payload.contentType === "string" ? normalizeText(payload.contentType) : "";
  const contentId = typeof payload.contentId === "string" ? normalizeText(payload.contentId) : "";
  if (!contentType || !contentId) {
    return mutationResponse({ error: "contentType and contentId are required." }, { status: 400 });
  }
  if (!isRatingContentType(contentType)) {
    return mutationResponse({ error: "Invalid content type." }, { status: 400 });
  }
  if (contentId.length > MAX_ID_LENGTH) {
    return mutationResponse({ error: "Invalid content id." }, { status: 400 });
  }

  // Never create an identity for removal or accept ownership from the body.
  // Restricted visitors may still withdraw their own contributions.
  const userId = getUserIdFromRequest(request);
  if (!userId) {
    return mutationResponse({ error: "Authentication required to remove a rating." }, { status: 401 });
  }

  try {
    const result = await removeRating({ contentType, contentId, userId });
    return mutationResponse({ success: true, rating: result.rating, summary: result.summary });
  } catch (error) {
    if (error instanceof RatingStoreUnavailableError) return unavailableResponse();
    throw error;
  }
});

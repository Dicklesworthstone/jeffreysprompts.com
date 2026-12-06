import { NextResponse, type NextRequest } from "next/server";
import { getOrCreateUserId, withUserId } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";
import { checkContentForSpam } from "@/lib/moderation/spam-check";
import { roadmapRepository } from "@/lib/roadmap/roadmap-repository";
import { withRoadmapStorage } from "@/lib/roadmap/route-helpers";

const limiter = createRateLimiter({ name: "roadmap-comments", windowMs: 15 * 60_000, maxRequests: 10 });

export const POST = withRoadmapStorage(withUserId(async function POST(
  request: NextRequest, context: { params: Promise<{ id: string }> },
) {
  const limit = await limiter.check(getTrustedClientIp(request));
  if (!limit.allowed) {
    return NextResponse.json({ message: limit.backendUnavailable
      ? "Comments are temporarily unavailable." : "Too many comments. Please try again later." }, {
      status: limit.backendUnavailable ? 503 : 429,
      headers: { "Cache-Control": "no-store", "Retry-After": String(limit.retryAfterSeconds) },
    });
  }

  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || !("content" in body) || typeof body.content !== "string") {
    return NextResponse.json({ message: "Enter a comment." }, { status: 400 });
  }
  const content = body.content.trim();
  const name = "userName" in body ? body.userName : "";
  if (!content || content.length > 2000 || typeof name !== "string" || name.trim().length > 80) {
    return NextResponse.json({ message: "Use up to 2,000 characters for the comment and 80 for your name." }, { status: 400 });
  }
  if (checkContentForSpam(name + "\n" + content).isSpam) {
    return NextResponse.json({ message: "This comment was flagged as spam." }, { status: 400 });
  }

  const { userId, cookie } = getOrCreateUserId(request);
  const moderationResponse = await checkCommunityWriteAccess(userId);
  if (moderationResponse) return moderationResponse;

  const { id } = await context.params;
  const comment = await roadmapRepository.comment({ featureId: id, userId, userName: name.trim() || "Anonymous", content });
  if (!comment) return NextResponse.json({ message: "Feature not found." }, { status: 404 });

  const response = NextResponse.json({ comment }, { status: 201, headers: { "Cache-Control": "no-store" } });
  if (cookie) response.cookies.set(cookie.name, cookie.value, cookie.options);
  return response;
}));

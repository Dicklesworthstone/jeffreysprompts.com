import { roadmapRepository, RoadmapUnavailableError } from "@/lib/roadmap/roadmap-repository";
import { withRoadmapStorage } from "@/lib/roadmap/route-helpers";
import { NextResponse, type NextRequest } from "next/server";
import {
  getFeatures,
  getRoadmapByStatus,
  getRoadmapStats,
  type FeatureStatus,
} from "@/lib/roadmap/roadmap-store";
import { getOrCreateUserId, UserIdConfigurationError, withUserId } from "@/lib/user-id";
import { checkCommunityWriteAccess } from "@/lib/moderation/moderation-http";
import { createRateLimiter, getTrustedClientIp, getAnonymousVoteFingerprint } from "@/lib/rate-limit";

const roadmapRateLimiter = createRateLimiter({
  name: "roadmap",
  windowMs: 60 * 60 * 1000, // 1 hour
  maxRequests: 5, // Limit feature requests to 5 per hour per IP
});

/**
 * GET /api/roadmap
 *
 * Get roadmap features with optional filtering and grouping.
 *
 * Query params:
 * - grouped: "true" to get features grouped by status
 * - status: filter by status (can be comma-separated)
 * - sortBy: "votes" | "newest" | "oldest"
 * - limit: max number of features
 * - stats: "true" to include statistics
 */
export const GET = withRoadmapStorage(async function GET(request: NextRequest) {
  const all = await roadmapRepository.all();
  const searchParams = request.nextUrl.searchParams;

  // Check if grouped view is requested
  const grouped = searchParams.get("grouped") === "true";
  const includeStats = searchParams.get("stats") === "true";

  if (grouped) {
    const roadmap = getRoadmapByStatus(all);
    const response: Record<string, unknown> = { roadmap };

    if (includeStats) {
      response.stats = getRoadmapStats(all);
    }

    return NextResponse.json(response, {
      headers: {
        "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
      },
    });
  }

  // Parse filter options with runtime validation
  const validStatuses = new Set<FeatureStatus>(["under_review", "planned", "in_progress", "shipped", "declined"]);
  const statusParam = searchParams.get("status");
  const filteredStatuses = statusParam
    ? statusParam.split(",").filter((s): s is FeatureStatus => validStatuses.has(s as FeatureStatus))
    : [];
  // Empty filter (all invalid values) = no filter, not "match nothing"
  const status = filteredStatuses.length > 0 ? filteredStatuses : undefined;

  const validSortBy = new Set(["votes", "newest", "oldest"]);
  const sortByParam = searchParams.get("sortBy");
  const sortBy = sortByParam && validSortBy.has(sortByParam)
    ? (sortByParam as "votes" | "newest" | "oldest")
    : undefined;

  const limitParam = searchParams.get("limit");
  const parsedLimit = limitParam ? parseInt(limitParam, 10) : undefined;
  const limit =
    parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
      ? parsedLimit
      : undefined;

  const features = getFeatures({ status, sortBy, limit }, all);

  const response: Record<string, unknown> = { features };

  if (includeStats) {
    response.stats = getRoadmapStats(all);
  }

  return NextResponse.json(response, {
    headers: {
      "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
    },
  });
});

/**
 * POST /api/roadmap
 *
 * Submit a new feature request.
 *
 * Body:
 * - title: string (required)
 * - description: string (required)
 * - useCase: string (optional)
 * - userName: string (optional)
 *
 * Uses the signed anonymous user cookie to track the submitter.
 */
export const POST = withRoadmapStorage(withUserId(async function POST(request: NextRequest) {
  const clientIp = getTrustedClientIp(request);
  const rateLimit = await roadmapRateLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      rateLimit.backendUnavailable
        ? { error: "roadmap_unavailable", message: "Feature submissions are temporarily unavailable." }
        : { error: "Too many requests", message: "You can only submit 5 feature requests per hour." },
      {
        status: rateLimit.backendUnavailable ? 503 : 429,
        headers: { "Cache-Control": "no-store", "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  try {
    const body = await request.json();

    const { title, description, useCase, userName } = body;
    const normalizedUseCase =
      typeof useCase === "string" ? useCase.trim() || undefined : undefined;
    const normalizedUserName =
      typeof userName === "string" ? userName.trim() || undefined : undefined;

    if (!title || typeof title !== "string" || title.trim().length < 5) {
      return NextResponse.json(
        { error: "invalid_title", message: "Title must be at least 5 characters" },
        { status: 400 }
      );
    }

    if (
      !description ||
      typeof description !== "string" ||
      description.trim().length < 20
    ) {
      return NextResponse.json(
        {
          error: "invalid_description",
          message: "Description must be at least 20 characters",
        },
        { status: 400 }
      );
    }

    if (title.trim().length > 100) {
      return NextResponse.json(
        { error: "title_too_long", message: "Title must be 100 characters or less" },
        { status: 400 }
      );
    }

    if (description.trim().length > 2000) {
      return NextResponse.json(
        {
          error: "description_too_long",
          message: "Description must be 2000 characters or less",
        },
        { status: 400 }
      );
    }

    if (useCase !== undefined && useCase !== null) {
      if (typeof useCase !== "string") {
        return NextResponse.json(
          { error: "invalid_use_case", message: "Use case must be a string" },
          { status: 400 }
        );
      }

      if (normalizedUseCase && normalizedUseCase.length > 1000) {
        return NextResponse.json(
          { error: "use_case_too_long", message: "Use case must be 1000 characters or less" },
          { status: 400 }
        );
      }
    }

    if (userName !== undefined && userName !== null) {
      if (typeof userName !== "string") {
        return NextResponse.json(
          { error: "invalid_user_name", message: "User name must be a string" },
          { status: 400 }
        );
      }

      if (normalizedUserName && normalizedUserName.length > 80) {
        return NextResponse.json(
          { error: "user_name_too_long", message: "User name must be 80 characters or less" },
          { status: 400 }
        );
      }
    }

    const { userId, cookie } = getOrCreateUserId(request);
    const moderationResponse = await checkCommunityWriteAccess(userId);
    if (moderationResponse) return moderationResponse;

    const feature = await roadmapRepository.submit({
      clientFingerprint: getAnonymousVoteFingerprint(request),
      title: title.trim(),
      description: description.trim(),
      useCase: normalizedUseCase,
      submittedBy: userId,
      submittedByName: normalizedUserName,
    });

    const response = NextResponse.json({ feature }, { status: 201 });

    if (cookie) {
      response.cookies.set(cookie.name, cookie.value, cookie.options);
    }

    return response;
  } catch (error) {
    if (error instanceof RoadmapUnavailableError || error instanceof UserIdConfigurationError) throw error;
    return NextResponse.json(
      { error: "invalid_json", message: "Invalid JSON body" },
      { status: 400 }
    );
  }
}));

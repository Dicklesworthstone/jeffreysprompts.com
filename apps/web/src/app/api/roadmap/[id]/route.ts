import { NextResponse, type NextRequest } from "next/server";
import { roadmapRepository } from "@/lib/roadmap/roadmap-repository";
import { withRoadmapStorage } from "@/lib/roadmap/route-helpers";
import { getUserIdFromRequest, withUserId } from "@/lib/user-id";

/**
 * GET /api/roadmap/[id]
 *
 * Get a single feature request with comments.
 *
 * Uses the signed anonymous user cookie to include voting status.
 */
export const GET = withRoadmapStorage(withUserId(async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  const userId = getUserIdFromRequest(request);
  const detail = await roadmapRepository.detail(id, userId);

  if (!detail) {
    return NextResponse.json(
      { error: "not_found", message: "Feature not found" },
      { status: 404 }
    );
  }

  const cacheControl = userId
    ? "private, max-age=30"
    : "public, s-maxage=30, stale-while-revalidate=60";

  return NextResponse.json(
    detail,
    {
      headers: {
        "Cache-Control": cacheControl,
        Vary: "Cookie",
      },
    }
  );
}));

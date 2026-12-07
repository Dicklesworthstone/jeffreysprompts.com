import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getRatingSummaries, RatingStoreUnavailableError, type RatingSummary, type RatingContentType } from "@/lib/ratings/rating-store";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows } from "@jeffreysprompts/core/prompts/workflows";

export interface RatingSummariesResponse {
  summaries: Record<string, RatingSummary>;
  generated_at: string;
  refresh_nonce?: string;
}

/**
 * GET /api/ratings/summaries
 *
 * Returns rating summaries for all prompts (or specified content type).
 * Used for sorting and filtering by rating in the UI.
 *
 * Query params:
 * - contentType: "prompt" | "bundle" | "workflow" | "collection" | "skill" (default: "prompt")
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const refreshNonce = searchParams.get("_refresh");
  if (refreshNonce !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(refreshNonce)) {
    return NextResponse.json({ error: "Invalid refresh token." }, {
      status: 400, headers: { "Cache-Control": "no-store" },
    });
  }
  const contentTypeParam = searchParams.get("contentType") ?? "prompt";

  // Validate content type before casting
  const validTypes: RatingContentType[] = ["prompt", "bundle", "workflow", "collection", "skill"];
  if (!validTypes.includes(contentTypeParam as RatingContentType)) {
    return NextResponse.json({ error: "Invalid content type." }, { status: 400 });
  }

  // Safe to cast after validation
  const contentType = contentTypeParam as RatingContentType;

  // Get all content IDs based on type
  let contentIds: string[] = [];
  if (contentType === "prompt") {
    contentIds = prompts.map((p) => p.id);
  } else if (contentType === "bundle") {
    contentIds = bundles.map((bundle) => bundle.id);
  } else if (contentType === "workflow") {
    contentIds = workflows.map((workflow) => workflow.id);
  }

  // Fetch summaries for all content items
  const summaries: Record<string, RatingSummary> = {};
  try {
    const ratings = await getRatingSummaries(contentIds.map((contentId) => ({ contentType, contentId })));
    for (const summary of ratings) {
      // Only include items with at least one vote
      if (summary.total > 0) summaries[summary.contentId] = summary;
    }
  } catch (error) {
    if (!(error instanceof RatingStoreUnavailableError)) throw error;
    return NextResponse.json({ error: error.message }, {
      status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" },
    });
  }

  return NextResponse.json(
    {
      summaries,
      generated_at: new Date().toISOString(),
      ...(refreshNonce ? { refresh_nonce: refreshNonce } : {}),
    } satisfies RatingSummariesResponse,
    {
      headers: {
        // A unique refresh after voting must observe a fresh snapshot. Normal
        // catalog reads retain the shared edge cache.
        "Cache-Control": refreshNonce ? "no-store" : "public, s-maxage=30, stale-while-revalidate=60",
      },
    }
  );
}

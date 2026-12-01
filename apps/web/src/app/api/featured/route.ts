import { NextRequest, NextResponse } from "next/server";
import {
  isFeatureType,
  isResourceType,
  type FeatureType,
  type ResourceType,
} from "@/lib/featured/featured-store";
import { createFeaturedRepository, FeaturedStoreUnavailableError } from "@/lib/featured/featured-repository";

export const runtime = "nodejs";

/**
 * GET /api/featured
 *
 * Query params:
 * - type: "staff_pick" | "featured" | "spotlight" | "all" (default: "all")
 * - resourceType: "prompt" | "bundle" | "workflow" | "collection" | "profile" | "all"
 * - category: string (optional)
 * - limit: number (default: 10, max: 50)
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const typeParam = searchParams.get("type") ?? "all";
    const resourceTypeParam = searchParams.get("resourceType") ?? "all";
    const category = searchParams.get("category") ?? undefined;
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get("limit") ?? "10", 10) || 10));

    let featureType: FeatureType | "all" = "all";
    if (typeParam !== "all") {
      if (!isFeatureType(typeParam)) {
        return NextResponse.json({
          success: false, error: "invalid_feature_type",
          message: "Invalid feature type. Valid types: staff_pick, featured, spotlight",
        }, { status: 400 });
      }
      featureType = typeParam;
    }

    let resourceType: ResourceType | "all" = "all";
    if (resourceTypeParam !== "all") {
      if (!isResourceType(resourceTypeParam)) {
        return NextResponse.json({
          success: false, error: "invalid_resource_type",
          message: "Invalid resource type. Valid types: prompt, bundle, workflow, collection, profile",
        }, { status: 400 });
      }
      resourceType = resourceTypeParam;
    }

    const { items } = await createFeaturedRepository().query({
      featureType, resourceType, category: category ?? null, limit,
    });
    return NextResponse.json({
      success: true, data: items,
      meta: { type: featureType, resourceType, count: items.length, limit },
    }, {
      headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" },
    });
  } catch (error) {
    if (error instanceof FeaturedStoreUnavailableError) {
      return NextResponse.json({
        success: false, error: "storage_unavailable", message: error.message,
      }, {
        status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" },
      });
    }
    console.error("Error fetching featured content:", error);
    return NextResponse.json({
      success: false, error: "internal_error", message: "Failed to fetch featured content",
    }, { status: 500 });
  }
}

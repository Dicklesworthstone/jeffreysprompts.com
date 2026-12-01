import { NextRequest, NextResponse } from "next/server";
import { checkAdminPermission } from "@/lib/admin/permissions";
import {
  FeaturedContentConflictError,
  isFeatureType,
  isResourceType,
  type FeatureType,
  type ResourceType,
} from "@/lib/featured/featured-store";
import {
  createFeaturedRepository,
  FeaturedInputError,
  FeaturedCatalogCapacityError,
  FeaturedStoreUnavailableError,
  FeaturedWriteConflictError,
} from "@/lib/featured/featured-repository";

export const runtime = "nodejs";

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function operationError(error: unknown) {
  if (error instanceof FeaturedStoreUnavailableError) {
    return adminJson(
      { success: false, error: "storage_unavailable", message: error.message },
      { status: 503, headers: { "Retry-After": "5" } }
    );
  }
  if (error instanceof FeaturedCatalogCapacityError) {
    return adminJson({ success: false, error: "capacity_limit", message: error.message }, { status: 409 });
  }
  if (error instanceof FeaturedInputError) {
    return adminJson({ success: false, error: "invalid_fields", message: error.message }, { status: 400 });
  }
  if (error instanceof FeaturedContentConflictError || error instanceof FeaturedWriteConflictError) {
    return adminJson({
      success: false,
      error: error instanceof FeaturedContentConflictError ? "already_featured" : "conflict_retry",
      message: error.message,
    }, { status: 409 });
  }
  console.error("Featured content operation failed:", error);
  return adminJson({
    success: false, error: "internal_error", message: "Featured content operation failed",
  }, { status: 500 });
}

/** List scheduled, current, or inactive content, with matching pagination totals. */
export async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.view_reported");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const searchParams = request.nextUrl.searchParams;
    const typeParam = searchParams.get("type") ?? "all";
    const featureType: FeatureType | "all" = isFeatureType(typeParam) ? typeParam : "all";
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") ?? "50", 10) || 50));
    const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
    const result = await createFeaturedRepository().query({
      featureType,
      includeInactive: searchParams.get("includeInactive") === "true",
      includeExpired: searchParams.get("includeInactive") === "true",
      limit,
      page,
    });
    return adminJson({
      success: true, data: result.items, stats: result.stats,
      meta: { count: result.items.length, ...result.pagination },
    });
  } catch (error) {
    return operationError(error);
  }
}

/** Schedule a new feature. The authenticated role supplies the audit identity. */
export async function POST(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return adminJson({ success: false, error: "invalid_body", message: "Invalid JSON body" }, { status: 400 });
    }
    if (!body.resourceType || !body.resourceId || !body.featureType) {
      return adminJson({
        success: false, error: "missing_fields",
        message: "resourceType, resourceId, and featureType are required",
      }, { status: 400 });
    }
    if (!isResourceType(body.resourceType)) {
      return adminJson({
        success: false, error: "invalid_resource_type", message: "Invalid resource type",
      }, { status: 400 });
    }
    if (!isFeatureType(body.featureType)) {
      return adminJson({
        success: false, error: "invalid_feature_type", message: "Invalid feature type",
      }, { status: 400 });
    }
    const item = await createFeaturedRepository().create({
      resourceType: body.resourceType as ResourceType,
      resourceId: body.resourceId,
      resourceTitle: body.resourceTitle ?? null,
      featureType: body.featureType as FeatureType,
      category: body.category ?? null,
      position: body.position ?? 0,
      headline: body.headline ?? null,
      description: body.description ?? null,
      startAt: body.startAt ?? null,
      endAt: body.endAt ?? null,
      featuredBy: auth.role,
    });
    return adminJson({ success: true, data: item });
  } catch (error) {
    return operationError(error);
  }
}

/** Edit an item, reorder explicit IDs, or atomically move within its active group. */
export async function PATCH(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return adminJson({ success: false, error: "invalid_body", message: "Invalid JSON body" }, { status: 400 });
    }
    const repository = createFeaturedRepository();
    if (body.action === "reorder") {
      await repository.reorder(body.ids);
      return adminJson({ success: true, message: "Reordered successfully" });
    }
    // Compute neighbors from the current server order, including other pages.
    if (body.action === "move") {
      const item = await repository.move(body.id, body.direction);
      if (!item) {
        return adminJson({
          success: false, error: "not_found", message: "Active featured content not found",
        }, { status: 404 });
      }
      return adminJson({ success: true, data: item });
    }
    if (!body.id) {
      return adminJson({
        success: false, error: "missing_id", message: "Item id is required for update",
      }, { status: 400 });
    }
    const item = await repository.update({
      id: body.id, position: body.position, headline: body.headline,
      description: body.description, endAt: body.endAt,
    });
    if (!item) {
      return adminJson({
        success: false, error: "not_found", message: "Featured content not found",
      }, { status: 404 });
    }
    return adminJson({ success: true, data: item });
  } catch (error) {
    return operationError(error);
  }
}

/** Deactivate a feature while retaining its history. */
export async function DELETE(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const id = request.nextUrl.searchParams.get("id");
    if (!id) {
      return adminJson({
        success: false, error: "missing_id", message: "Item id is required",
      }, { status: 400 });
    }
    const item = await createFeaturedRepository().remove(id);
    if (!item) {
      return adminJson({
        success: false, error: "not_found", message: "Featured content not found",
      }, { status: 404 });
    }
    return adminJson({ success: true, message: "Featured content removed", data: item });
  } catch (error) {
    return operationError(error);
  }
}

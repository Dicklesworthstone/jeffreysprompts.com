import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { createHistoryRepository, HISTORY_PAGE_LIMIT, HistoryUnavailableError } from "@/lib/history/history-repository";
import { isHistoryResourceType } from "@/lib/history/types";
import { getOrCreateUserId, withUserId } from "@/lib/user-id";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

const MAX_ID_LENGTH = 200;
const MAX_SOURCE_LENGTH = 100;
const MAX_QUERY_LENGTH = 500;
function withHistory(handler: (request: NextRequest) => Promise<NextResponse>) {
  return withUserId(async (request: NextRequest) => {
    try {
      const response = await handler(request);
      response.headers.set("Cache-Control", "private, no-store");
      return response;
    } catch (error) {
      if (!(error instanceof HistoryUnavailableError)) throw error;
      return NextResponse.json({ error: error.message, code: "storage_unavailable" }, {
        status: 503, headers: { "Retry-After": "5", "Cache-Control": "private, no-store" },
      });
    }
  });
}

const historyWriteLimiter = createRateLimiter({
  name: "history-write-ip",
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 60,
});

function normalizeText(value: string) {
  return value.trim();
}

export const GET = withHistory(async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const { userId, cookie } = getOrCreateUserId(request);
  const resourceType = searchParams.get("resourceType") ?? "";
  const limitParam = searchParams.get("limit") ?? "";

  const parsedLimit = limitParam ? Number(limitParam) : NaN;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(1, Math.floor(parsedLimit)), HISTORY_PAGE_LIMIT)
    : 20;

  if (resourceType && !isHistoryResourceType(resourceType)) {
    return NextResponse.json({ error: "Invalid resource type." }, { status: 400 });
  }

  // After validation, narrow the type for TypeScript
  const validResourceType = resourceType && isHistoryResourceType(resourceType) ? resourceType : null;

  const items = await createHistoryRepository().listHistory({
    userId,
    resourceType: validResourceType,
    limit,
  });

  const response = NextResponse.json({ items, count: items.length });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
});

export const POST = withHistory(async function POST(request: NextRequest) {
  const writeLimit = await historyWriteLimiter.check(getTrustedClientIp(request));
  if (!writeLimit.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": writeLimit.retryAfterSeconds.toString() },
      }
    );
  }

  let payload: Record<string, unknown>;

  try {
    payload = await request.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid body");
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const resourceType =
    typeof payload.resourceType === "string" ? normalizeText(payload.resourceType) : "";
  const resourceId =
    typeof payload.resourceId === "string" ? normalizeText(payload.resourceId) : "";
  const searchQuery =
    typeof payload.searchQuery === "string" ? normalizeText(payload.searchQuery) : "";
  const source = typeof payload.source === "string" ? normalizeText(payload.source) : "";

  if (!resourceType) {
    return NextResponse.json(
      { error: "resourceType is required." },
      { status: 400 }
    );
  }

  if (!isHistoryResourceType(resourceType)) {
    return NextResponse.json({ error: "Invalid resource type." }, { status: 400 });
  }

  if (resourceType !== "search") {
    if (!resourceId) {
      return NextResponse.json({ error: "resourceId is required." }, { status: 400 });
    }
    if (resourceId.length > MAX_ID_LENGTH) {
      return NextResponse.json({ error: "Invalid resource id." }, { status: 400 });
    }
  } else if (!searchQuery) {
    return NextResponse.json({ error: "searchQuery is required." }, { status: 400 });
  }

  if (searchQuery.length > MAX_QUERY_LENGTH) {
    return NextResponse.json({ error: "Search query too long." }, { status: 400 });
  }

  if (source && source.length > MAX_SOURCE_LENGTH) {
    return NextResponse.json({ error: "Invalid source." }, { status: 400 });
  }

  const { userId, cookie } = getOrCreateUserId(request);
  const item = await createHistoryRepository().recordView({
    userId,
    resourceType,
    resourceId: resourceId || null,
    searchQuery: searchQuery || null,
    source: source || null,
  });

  const response = NextResponse.json({
    success: true,
    item,
  });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
});

export const DELETE = withHistory(async function DELETE(request: NextRequest) {
  const { userId, cookie } = getOrCreateUserId(request);

  await createHistoryRepository().clearHistory(userId);

  const response = NextResponse.json({ success: true });

  if (cookie) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  return response;
});

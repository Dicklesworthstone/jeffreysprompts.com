import { NextRequest, NextResponse } from "next/server";
import { getPrompt } from "@jeffreysprompts/core/prompts";
import { getBundle } from "@jeffreysprompts/core/prompts/bundles";
import { getWorkflow } from "@jeffreysprompts/core/prompts/workflows";
import {
  getShareLinkByCode,
  recordShareLinkView,
  revokeShareLink,
  updateShareLinkSettings,
  ShareLinkStoreUnavailableError,
  type ShareLink,
} from "@/lib/share-links/share-link-store";
import { withShareLinkStore } from "@/lib/share-links/share-link-http";
import { getUserIdFromRequest } from "@/lib/user-id";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

const MAX_PASSWORD_LENGTH = 64;
const MAX_EXPIRES_IN_DAYS = 365;

// Rate limiting for share link lookups to prevent enumeration attacks
// More permissive than password verification: 30 requests per minute per IP
const MAX_LOOKUPS_PER_WINDOW = 30;
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_RATE_LIMIT_BUCKETS = 10_000;
const shareLookupLimiter = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  maxRequests: MAX_LOOKUPS_PER_WINDOW,
  maxBuckets: MAX_RATE_LIMIT_BUCKETS,
  name: "share-link-lookups",
});

async function checkRateLimit(request: NextRequest): Promise<NextResponse | null> {
  const clientIp = getTrustedClientIp(request);
  const result = await shareLookupLimiter.check(clientIp);
  if (result.backendUnavailable) throw new ShareLinkStoreUnavailableError();

  if (!result.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": result.retryAfterSeconds.toString() },
      }
    );
  }

  return null;
}

function isOwner(link: ShareLink, userId: string | null): boolean {
  if (!userId) return false;
  if (!link.userId) return false;
  return link.userId === userId;
}

function resolveContent(contentType: string, contentId: string): unknown | null {
  if (contentType === "prompt") return getPrompt(contentId) ?? null;
  if (contentType === "bundle") return getBundle(contentId) ?? null;
  if (contentType === "workflow") return getWorkflow(contentId) ?? null;
  return null;
}

function isExpired(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) return true;
  return parsed.getTime() < Date.now();
}

function parseExpiresAt(
  value: unknown
): string | null | "invalid" | "past" | "too_long" | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") return "invalid";
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return "invalid";
  if (parsed.getTime() < Date.now()) return "past";
  if (parsed.getTime() - Date.now() > MAX_EXPIRES_IN_DAYS * 24 * 60 * 60 * 1000) {
    return "too_long";
  }
  return parsed.toISOString();
}

/**
 * GET /api/share/[code]
 *
 * Retrieve a share link and its content.
 *
 * Security notes:
 * - Rate limited to prevent enumeration attacks (30 req/min per IP)
 * - Password-protected links return 401 with requiresPassword flag
 * - This does reveal link existence vs non-existence, which is a deliberate
 *   UX trade-off. The rate limiting and high entropy of link codes (57^12)
 *   make enumeration impractical. For high-security use cases, consider
 *   using password protection.
 */
export const GET = withShareLinkStore(async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  // Check rate limit before processing
  const rateLimitResponse = await checkRateLimit(request);
  if (rateLimitResponse) return rateLimitResponse;

  const { code: rawCode } = await params;
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!code) {
    return NextResponse.json({ error: "Missing share code." }, { status: 400 });
  }

  const link = await getShareLinkByCode(code);
  if (!link || !link.isActive) {
    return NextResponse.json({ error: "Share link not found." }, { status: 404 });
  }

  if (isExpired(link.expiresAt)) {
    return NextResponse.json(
      {
        error: "Share link expired.",
        expiresAt: link.expiresAt,
      },
      { status: 410 }
    );
  }

  if (link.passwordHash) {
    return NextResponse.json({ requiresPassword: true }, { status: 401 });
  }

  const content = resolveContent(link.contentType, link.contentId);
  if (!content) {
    return NextResponse.json({ error: "Shared content not found." }, { status: 404 });
  }

  const viewed = await recordShareLinkView({
    code,
    expectedPasswordHash: link.passwordHash ?? null,
    ip: getTrustedClientIp(request),
    userAgent: request.headers.get("user-agent"),
  });
  if (!viewed) {
    return NextResponse.json(
      { error: "Share link changed. Please reload and try again." },
      { status: 409 }
    );
  }

  return NextResponse.json(
    {
      link: {
        code: link.linkCode,
        contentType: link.contentType,
        contentId: link.contentId,
        viewCount: viewed.viewCount,
        expiresAt: viewed.expiresAt,
        createdAt: link.createdAt,
      },
      content,
    }
  );
});

export const PUT = withShareLinkStore(async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  const rateLimitResponse = await checkRateLimit(request);
  if (rateLimitResponse) return rateLimitResponse;

  const { code: rawCode } = await params;
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!code) {
    return NextResponse.json({ error: "Missing share code." }, { status: 400 });
  }

  const existing = await getShareLinkByCode(code);
  if (!existing || !existing.isActive) {
    return NextResponse.json({ error: "Share link not found." }, { status: 404 });
  }

  const userId = getUserIdFromRequest(request);
  if (!userId || !isOwner(existing, userId)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 403 });
  }

  let payload: { password?: string | null; expiresAt?: string | null };
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  let password: string | null | undefined;
  if (payload.password === undefined) {
    password = undefined;
  } else if (payload.password === null) {
    password = null;
  } else if (typeof payload.password === "string") {
    password = payload.password.trim();
  } else {
    return NextResponse.json({ error: "Invalid password value." }, { status: 400 });
  }

  if (password && password.length > MAX_PASSWORD_LENGTH) {
    return NextResponse.json(
      { error: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.` },
      { status: 400 }
    );
  }

  const parsedExpiresAt = parseExpiresAt(payload.expiresAt);
  if (parsedExpiresAt === "invalid") {
    return NextResponse.json({ error: "Invalid expiration date." }, { status: 400 });
  }
  if (parsedExpiresAt === "past") {
    return NextResponse.json({ error: "Expiration must be in the future." }, { status: 400 });
  }
  if (parsedExpiresAt === "too_long") {
    return NextResponse.json(
      { error: `Expiration must be ${MAX_EXPIRES_IN_DAYS} days or fewer.` },
      { status: 400 }
    );
  }

  const updated = await updateShareLinkSettings({
    code,
    userId,
    password: password === "" ? null : password,
    expiresAt: parsedExpiresAt === undefined ? undefined : parsedExpiresAt,
  });

  if (!updated) {
    return NextResponse.json({ error: "Share link not found." }, { status: 404 });
  }

  return NextResponse.json({
    link: {
      code: updated.linkCode,
      contentType: updated.contentType,
      contentId: updated.contentId,
      viewCount: updated.viewCount,
      expiresAt: updated.expiresAt,
      createdAt: updated.createdAt,
      isActive: updated.isActive,
    },
  });
});

export const DELETE = withShareLinkStore(async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  const rateLimitResponse = await checkRateLimit(request);
  if (rateLimitResponse) return rateLimitResponse;

  const { code: rawCode } = await params;
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!code) {
    return NextResponse.json({ error: "Missing share code." }, { status: 400 });
  }

  const existing = await getShareLinkByCode(code);
  if (!existing || !existing.isActive) {
    return NextResponse.json({ error: "Share link not found." }, { status: 404 });
  }

  const userId = getUserIdFromRequest(request);
  if (!userId || !isOwner(existing, userId)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 403 });
  }

  const revoked = await revokeShareLink(code, userId);
  if (!revoked) {
    return NextResponse.json({ error: "Share link not found." }, { status: 404 });
  }

  return NextResponse.json({
    success: true,
    link: {
      code: revoked.linkCode,
      isActive: revoked.isActive,
    },
  });
});

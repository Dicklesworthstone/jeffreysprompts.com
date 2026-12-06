import { NextRequest, NextResponse } from "next/server";
import { resolveShareContent } from "@/lib/share-links/share-content";
import {
  getShareLinkByCode,
  recordShareLinkView,
  verifyPassword,
  ShareLinkStoreUnavailableError,
} from "@/lib/share-links/share-link-store";
import { withShareLinkStore } from "@/lib/share-links/share-link-http";
import { createRateLimiter, getTrustedClientIp, type RateLimitResult } from "@/lib/rate-limit";

// Rate limiting for password verification to prevent brute-force attacks
// More restrictive than general reports: 5 attempts per 15 minutes per IP+code combo
const MAX_ATTEMPTS_PER_WINDOW = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_RATE_LIMIT_BUCKETS = 10_000;
// Admit the client before allocating a code-specific bucket or reading storage.
// Nonexistent codes and cookie resets share the same verification budget.
const verifyIpRateLimiter = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  maxRequests: 20,
  maxBuckets: MAX_RATE_LIMIT_BUCKETS,
  name: "share-link-verify-ip",
});
const verifyRateLimiter = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  maxRequests: MAX_ATTEMPTS_PER_WINDOW,
  maxBuckets: MAX_RATE_LIMIT_BUCKETS,
  name: "share-link-verify",
});

function getRateLimitKey(ip: string, code: string): string {
  // Rate limit per IP + share code combination to prevent targeted attacks
  return `${ip}:${code}`;
}

function rateLimitResponse(result: RateLimitResult): NextResponse | null {
  if (result.backendUnavailable) throw new ShareLinkStoreUnavailableError();
  if (result.allowed) return null;
  return NextResponse.json(
    { error: "Too many attempts. Please try again later." },
    { status: 429, headers: { "Retry-After": result.retryAfterSeconds.toString() } }
  );
}

function isExpired(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) return true;
  return parsed.getTime() < Date.now();
}

export const POST = withShareLinkStore(async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ code: string }> }
) {
  const clientIp = getTrustedClientIp(request);
  const ipLimitResponse = rateLimitResponse(await verifyIpRateLimiter.check(clientIp));
  if (ipLimitResponse) return ipLimitResponse;

  const { code: rawCode } = await params;
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!code) {
    return NextResponse.json({ error: "Missing share code." }, { status: 400 });
  }

  // Apply rate limiting BEFORE processing to prevent enumeration attacks
  const rateLimitKey = getRateLimitKey(clientIp, code);
  const codeLimitResponse = rateLimitResponse(await verifyRateLimiter.check(rateLimitKey));
  if (codeLimitResponse) return codeLimitResponse;

  let payload: { password?: string | null };
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (payload.password === undefined || payload.password === null) {
    return NextResponse.json({ error: "Password is required." }, { status: 400 });
  }
  if (typeof payload.password !== "string") {
    return NextResponse.json({ error: "Invalid password value." }, { status: 400 });
  }
  const passwordInput = payload.password.trim();
  if (!passwordInput) {
    return NextResponse.json({ error: "Password is required." }, { status: 400 });
  }
  if (passwordInput.length > 64) {
    return NextResponse.json({ error: "Password must be 64 characters or fewer." }, { status: 400 });
  }

  const link = await getShareLinkByCode(code);
  if (!link || !link.isActive) {
    return NextResponse.json({ error: "Share link not found." }, { status: 404 });
  }

  if (isExpired(link.expiresAt)) {
    return NextResponse.json({ error: "Share link expired." }, { status: 410 });
  }

  if (!verifyPassword(passwordInput, link.passwordHash)) {
    return NextResponse.json({ error: "Invalid password." }, { status: 401 });
  }

  const content = resolveShareContent(link);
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
    },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
});

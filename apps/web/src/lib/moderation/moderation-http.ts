import { NextResponse } from "next/server";
import { enforceUserAccess, ModerationStoreUnavailableError } from "./action-repository";

const PRIVATE_NO_STORE = "private, no-store, max-age=0";

/**
 * Check a verified visitor identity before a community mutation. Callers keep
 * their existing IP quotas first, and leave reads and removal actions available.
 */
export async function checkCommunityWriteAccess(userId: string): Promise<NextResponse | null> {
  try {
    const enforcement = await enforceUserAccess(userId);
    if (enforcement.allowed) return null;

    const message = enforcement.message ?? "Community contributions are restricted for this visitor.";
    return NextResponse.json({
      error: message,
      message,
      code: "moderation_restricted",
      status: enforcement.status.status,
      actionId: enforcement.status.actionId ?? null,
      endsAt: enforcement.status.endsAt ?? null,
      redirectTo: enforcement.redirectTo ?? "/suspended",
    }, {
      status: 403,
      headers: { "Cache-Control": PRIVATE_NO_STORE },
    });
  } catch (error) {
    if (!(error instanceof ModerationStoreUnavailableError)) throw error;

    return moderationUnavailableResponse();
  }
}

/** Share the same retryable, non-cacheable failure with the visitor status API. */
export function moderationUnavailableResponse(): NextResponse {
  const message = "Community contributions are temporarily unavailable. Please try again later.";
  return NextResponse.json({ error: message, message, code: "moderation_unavailable" }, {
    status: 503,
    headers: { "Cache-Control": PRIVATE_NO_STORE, "Retry-After": "5" },
  });
}

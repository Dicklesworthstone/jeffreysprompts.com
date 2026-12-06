import { NextResponse, type NextRequest } from "next/server";
import { getUserIdFromRequest, withUserId } from "@/lib/user-id";
import { enforceUserAccess, ModerationStoreUnavailableError } from "@/lib/moderation/action-repository";
import { moderationUnavailableResponse } from "@/lib/moderation/moderation-http";

const headers = { "Cache-Control": "private, no-store, max-age=0" };

/** Read only the caller's signed visitor identity, without creating a cookie. */
export const GET = withUserId(async function GET(request: NextRequest) {
  const userId = getUserIdFromRequest(request);
  if (!userId) {
    return NextResponse.json({ allowed: true, status: { status: "active" } }, { headers });
  }

  try {
    // EnforcementResult contains public status only, never staff notes,
    // investigation details, or another visitor's moderation history.
    return NextResponse.json(await enforceUserAccess(userId), { headers });
  } catch (error) {
    if (!(error instanceof ModerationStoreUnavailableError)) throw error;
    return moderationUnavailableResponse();
  }
});

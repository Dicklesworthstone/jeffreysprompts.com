import { NextResponse } from "next/server";
import { withUserId } from "@/lib/user-id";
import { ShareLinkStoreUnavailableError } from "./share-link-store";

/** Access settings can change at any time, including for unprotected links. */
export function withShareLinkStore<Args extends unknown[]>(
  handler: (...args: Args) => Promise<NextResponse>
): (...args: Args) => Promise<NextResponse> {
  return withUserId(async (...args) => {
    let response: NextResponse;
    try {
      response = await handler(...args);
    } catch (error) {
      if (!(error instanceof ShareLinkStoreUnavailableError)) throw error;
      response = NextResponse.json(
        { error: error.message },
        { status: 503, headers: { "Retry-After": "5" } }
      );
    }
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  });
}

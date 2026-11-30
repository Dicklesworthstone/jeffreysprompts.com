import { NextResponse } from "next/server";
import { withUserId } from "@/lib/user-id";
import { ReviewStoreUnavailableError } from "./review-repository";

/** Reviews can be edited, deleted or hidden by reports at any time. */
export function withReviewStore<Args extends unknown[]>(
  handler: (...args: Args) => Promise<NextResponse>
): (...args: Args) => Promise<NextResponse> {
  return withUserId(async (...args) => {
    let response: NextResponse;
    try {
      response = await handler(...args);
    } catch (error) {
      if (!(error instanceof ReviewStoreUnavailableError)) throw error;
      response = NextResponse.json(
        { error: error.message },
        { status: 503, headers: { "Retry-After": "5" } }
      );
    }
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  });
}

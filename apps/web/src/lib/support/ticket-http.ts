import { NextResponse, type NextRequest } from "next/server";
import { SupportTicketSearchTooBroadError, SupportTicketStoreUnavailableError } from "./ticket-repository";

/** Ticket bodies, contact information and capability tokens must never be cached. */
export function withSupportStore(handler: (request: NextRequest) => Promise<NextResponse>) {
  return async (request: NextRequest): Promise<NextResponse> => {
    let response: NextResponse;
    try {
      response = await handler(request);
    } catch (error) {
      if (error instanceof SupportTicketStoreUnavailableError) {
        response = NextResponse.json(
          { error: error.message, code: "storage_unavailable" },
          { status: 503, headers: { "Retry-After": "5" } }
        );
      } else if (error instanceof SupportTicketSearchTooBroadError) {
        response = NextResponse.json({ error: error.message, code: "search_too_broad" }, { status: 422 });
      } else {
        throw error;
      }
    }
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  };
}

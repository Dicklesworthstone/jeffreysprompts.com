import { NextResponse } from "next/server";
import {
  AppealInputError, AppealConflictError, AppealCapacityError, AppealStoreUnavailableError,
} from "./appeal-repository";
import {
  ModerationInputError, ModerationConflictError, ModerationCapacityError, ModerationStoreUnavailableError,
} from "./action-repository";

/** Protect private appeal responses and report durable storage failures honestly. */
export function withAppealStore<Args extends unknown[]>(handler: (...args: Args) => Promise<NextResponse>) {
  return async (...args: Args): Promise<NextResponse> => {
    let response: NextResponse;
    try {
      response = await handler(...args);
    } catch (error) {
      if (error instanceof AppealStoreUnavailableError || error instanceof ModerationStoreUnavailableError) {
        response = NextResponse.json({ error: "Appeals are temporarily unavailable. Please refresh and try again." }, {
          status: 503, headers: { "Retry-After": "5" },
        });
      } else if (error instanceof AppealConflictError || error instanceof AppealCapacityError ||
          error instanceof ModerationConflictError || error instanceof ModerationCapacityError) {
        response = NextResponse.json({ error: error.message }, { status: 409 });
      } else if (error instanceof AppealInputError || error instanceof ModerationInputError || error instanceof SyntaxError) {
        response = NextResponse.json({ error: error instanceof SyntaxError ? "Invalid JSON body." : error.message }, { status: 400 });
      } else {
        throw error;
      }
    }
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  };
}

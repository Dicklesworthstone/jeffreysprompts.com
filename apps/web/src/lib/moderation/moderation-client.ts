/** A blocked contribution has an actionable status page; other failures do not. */
export class ModerationRestrictionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModerationRestrictionError";
  }
}

/** Preserve the server's readable message without trusting a redirect URL. */
export function communityMutationError(status: number, payload: unknown, fallback: string): Error {
  const data: Record<string, unknown> = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
  const message = typeof data.message === "string" && data.message.trim()
    ? data.message
    : typeof data.error === "string" && data.error.trim()
      ? data.error
      : fallback;
  return status === 403 && data.code === "moderation_restricted"
    ? new ModerationRestrictionError(message)
    : new Error(message);
}

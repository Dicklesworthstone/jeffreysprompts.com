import type { RatingContentType, RatingSummary } from "./rating-store";

/** Validate counts before presenting an API response as confirmed community feedback. */
export function isRatingSummary(
  value: unknown,
  target: { contentType: RatingContentType; contentId: string }
): value is RatingSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const summary = value as Record<string, unknown>;
  const { upvotes, downvotes, total, approvalRate, lastUpdated } = summary;
  return summary.contentType === target.contentType && summary.contentId === target.contentId &&
    typeof upvotes === "number" && Number.isSafeInteger(upvotes) && upvotes >= 0 &&
    typeof downvotes === "number" && Number.isSafeInteger(downvotes) && downvotes >= 0 &&
    typeof total === "number" && Number.isSafeInteger(total) && total === upvotes + downvotes &&
    approvalRate === (total === 0 ? 0 : Math.round((upvotes / total) * 100)) &&
    (lastUpdated === null || (typeof lastUpdated === "string" && Number.isFinite(Date.parse(lastUpdated))));
}

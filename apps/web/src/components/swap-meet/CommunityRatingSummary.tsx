import { RatingDisplay } from "@/components/ratings/RatingDisplay";
import type { RatingSummary } from "@/lib/ratings/rating-store";
import { siteHasStorage } from "@/lib/redis-command";

export interface CommunityRatingState {
  summary: RatingSummary | null;
  loading: boolean;
  error: string | null;
}

/** Binary votes are approval percentages; unavailable feedback is never a zero score. */
export function CommunityRatingSummary({
  summary, loading, error, detailed = false,
}: CommunityRatingState & { detailed?: boolean }) {
  if (!siteHasStorage()) return null;
  if (!summary) {
    return <span className="text-sm text-neutral-500" role="status">
      {loading ? "Loading votes…" : error ? "Votes unavailable" : "No votes yet"}
    </span>;
  }

  return (
    <div className="space-y-1" aria-live="polite">
      {summary.total === 0 ? <span className="text-sm text-neutral-500">No votes yet</span>
        : <RatingDisplay contentType={summary.contentType} contentId={summary.contentId}
          summary={summary} variant={detailed ? "detailed" : "compact"} />}
      {error && <p className="text-xs text-amber-700 dark:text-amber-400">Last confirmed rating; update unavailable.</p>}
      {!error && loading && <p className="text-xs text-neutral-500">Updating ratings…</p>}
    </div>
  );
}

import type { RatingSummary, RatingValue } from "@/lib/ratings/rating-store";

const RATING_UPDATED_EVENT = "jfp:rating-updated";

interface RatingUpdate {
  summary: RatingSummary;
  userRating: RatingValue | null;
}

/** Share confirmed mutations with this page's other rating consumers only. */
export function publishRatingUpdate(update: RatingUpdate): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<RatingUpdate>(RATING_UPDATED_EVENT, { detail: update }));
  }
}

export function subscribeToRatingUpdates(listener: (update: RatingUpdate) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (event: Event) => listener((event as CustomEvent<RatingUpdate>).detail);
  window.addEventListener(RATING_UPDATED_EVENT, handler);
  return () => window.removeEventListener(RATING_UPDATED_EVENT, handler);
}

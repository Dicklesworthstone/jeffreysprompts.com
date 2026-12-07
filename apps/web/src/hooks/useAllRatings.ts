"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import type { RatingSummary } from "@/lib/ratings/rating-store";
import { subscribeToRatingUpdates } from "@/lib/ratings/rating-events";

interface AllRatingsState {
  summaries: Record<string, RatingSummary>;
  loading: boolean;
  error: string | null;
  lastUpdated: string | null;
}

interface UseAllRatingsReturn extends AllRatingsState {
  refresh: () => Promise<void>;
  getRating: (contentId: string) => RatingSummary | null;
}

/**
 * Hook for fetching all prompt rating summaries at once.
 * Used for sorting/filtering prompts by rating.
 */
export function useAllRatings(): UseAllRatingsReturn {
  const [state, setState] = useState<AllRatingsState>({
    summaries: {},
    loading: true,
    error: null,
    lastUpdated: null,
  });

  const mountedRef = useRef(true);
  const activeRequest = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const confirmedUpdates = useRef(new Map<string, { summary: RatingSummary; revision: number }>());

  const fetchRatings = useCallback(async () => {
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const startedAtRevision = revision.current;
    // Ordinary reads may use the public edge cache. Once this page has changed
    // a vote, each refresh needs its own server snapshot, including after the
    // final vote was removed (whose summary has no lastUpdated timestamp).
    const refreshNonce = startedAtRevision > 0 ? crypto.randomUUID() : null;
    const url = refreshNonce ? `/api/ratings/summaries?_refresh=${refreshNonce}` : "/api/ratings/summaries";
    const isCurrent = () => mountedRef.current && activeRequest.current === controller && !controller.signal.aborted;
    try {
      const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!res.ok) {
        throw new Error("Failed to fetch ratings");
      }
      const data = await res.json();
      if (refreshNonce && data.refresh_nonce !== refreshNonce) {
        throw new Error("Ratings could not be refreshed. Please try again.");
      }
      if (isCurrent()) {
        const summaries = { ...data.summaries };
        // The response may have been generated before a vote confirmed while
        // this request was in flight. Keep that receipt for the affected item.
        for (const [contentId, update] of confirmedUpdates.current) {
          if (update.revision > startedAtRevision) {
            if (update.summary.total > 0) summaries[contentId] = update.summary;
            else delete summaries[contentId];
          } else {
            // A fresh response started after this receipt supersedes its
            // overlay; retain no per-mutation history after reconciliation.
            confirmedUpdates.current.delete(contentId);
          }
        }
        setState({
          summaries,
          loading: false,
          error: null,
          lastUpdated: data.generated_at,
        });
      }
    } catch (err) {
      // Don't update state for aborted requests
      if (err instanceof Error && err.name === "AbortError") return;
      if (isCurrent()) {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : "Unknown error",
        }));
      }
    } finally {
      if (activeRequest.current === controller) activeRequest.current = null;
    }
  }, []);

  const getRating = useCallback(
    (contentId: string): RatingSummary | null => {
      return state.summaries[contentId] ?? null;
    },
    [state.summaries]
  );

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeToRatingUpdates(({ summary }) => {
      if (summary.contentType !== "prompt") return;
      confirmedUpdates.current.set(summary.contentId, { summary, revision: ++revision.current });
      setState((previous) => {
        const summaries = { ...previous.summaries };
        if (summary.total > 0) summaries[summary.contentId] = summary;
        else delete summaries[summary.contentId];
        return { ...previous, summaries };
      });
    });
    void fetchRatings();

    return () => {
      unsubscribe();
      mountedRef.current = false;
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [fetchRatings]);

  return {
    ...state,
    refresh: () => fetchRatings(),
    getRating,
  };
}

export default useAllRatings;

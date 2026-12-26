"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import type { RatingContentType, RatingSummary } from "@/lib/ratings/rating-store";
import { subscribeToRatingUpdates } from "@/lib/ratings/rating-events";
import { isRatingSummary } from "@/lib/ratings/rating-response";
import { siteHasStorage } from "@/lib/redis-command";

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

interface UseAllRatingsOptions {
  contentType?: RatingContentType;
  // Discovery routes reached after a detail-page vote need a new server
  // snapshot even when the previous hook instance has already unmounted.
  fresh?: boolean;
}

function emptyState(): AllRatingsState {
  return { summaries: {}, loading: siteHasStorage(), error: null, lastUpdated: null };
}

function readSummaries(value: unknown, contentType: RatingContentType): Record<string, RatingSummary> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Ratings could not be loaded. Please try again.");
  }
  const summaries: Record<string, RatingSummary> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!isRatingSummary(raw, { contentType, contentId: id })) {
      throw new Error("Ratings could not be loaded. Please try again.");
    }
    if (raw.total > 0) summaries[id] = raw;
  }
  return summaries;
}

/**
 * Fetch one content catalog's rating summaries together for sorting/filtering.
 * A same-named curated and community prompt must never share a vote snapshot.
 */
export function useAllRatings({ contentType = "prompt", fresh = false }: UseAllRatingsOptions = {}): UseAllRatingsReturn {
  const scopeKey = JSON.stringify([contentType, fresh]);
  const [state, setState] = useState<AllRatingsState & { contentType: RatingContentType }>({
    ...emptyState(), contentType,
  });

  const mountedRef = useRef(false);
  const activeScope = useRef<string | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const confirmedUpdates = useRef(new Map<string, { summary: RatingSummary; revision: number }>());

  const fetchRatings = useCallback(async () => {
    if (!siteHasStorage() || !mountedRef.current || activeScope.current !== scopeKey) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const startedAtRevision = revision.current;
    // Ordinary reads may use the public edge cache. Once this page has changed
    // a vote, each refresh needs its own server snapshot, including after the
    // final vote was removed (whose summary has no lastUpdated timestamp).
    const refreshNonce = fresh || startedAtRevision > 0 ? crypto.randomUUID() : null;
    const params = new URLSearchParams();
    if (contentType !== "prompt") params.set("contentType", contentType);
    if (refreshNonce) params.set("_refresh", refreshNonce);
    const url = "/api/ratings/summaries" + (params.size ? "?" + params : "");
    const isCurrent = () => mountedRef.current && activeScope.current === scopeKey
      && activeRequest.current === controller && !controller.signal.aborted;
    setState((previous) => ({
      ...(previous.contentType === contentType ? previous : emptyState()),
      contentType, loading: true, error: null,
    }));
    try {
      const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
      // Read error replies too: one that is never read keeps its request open.
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error("Failed to fetch ratings");
      }
      if (!data || typeof data !== "object" || Array.isArray(data)
        || typeof data.generated_at !== "string" || !Number.isFinite(Date.parse(data.generated_at))) {
        throw new Error("Ratings could not be loaded. Please try again.");
      }
      if (refreshNonce && data.refresh_nonce !== refreshNonce) {
        throw new Error("Ratings could not be refreshed. Please try again.");
      }
      if (isCurrent()) {
        const summaries = readSummaries(data.summaries, contentType);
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
          contentType,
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
  }, [contentType, fresh, scopeKey]);

  const visible = state.contentType === contentType ? state : emptyState();

  const getRating = useCallback(
    (contentId: string): RatingSummary | null => {
      return visible.summaries[contentId] ?? null;
    },
    [visible.summaries]
  );

  useEffect(() => {
    mountedRef.current = true;
    activeScope.current = scopeKey;
    revision.current = 0;
    confirmedUpdates.current.clear();
    const unsubscribe = subscribeToRatingUpdates(({ summary }) => {
      if (summary.contentType !== contentType || activeScope.current !== scopeKey) return;
      confirmedUpdates.current.set(summary.contentId, { summary, revision: ++revision.current });
      setState((previous) => {
        const current = previous.contentType === contentType ? previous : emptyState();
        const summaries = { ...current.summaries };
        if (summary.total > 0) summaries[summary.contentId] = summary;
        else delete summaries[summary.contentId];
        return { ...current, contentType, summaries };
      });
    });
    void fetchRatings();
    // Recover after offline browsing and observe votes from another tab when
    // readers return. Curated consumers retain their existing refresh policy.
    const refreshCommunity = () => { if (contentType === "community-prompt") void fetchRatings(); };
    window.addEventListener("focus", refreshCommunity);
    window.addEventListener("online", refreshCommunity);

    return () => {
      window.removeEventListener("focus", refreshCommunity);
      window.removeEventListener("online", refreshCommunity);
      unsubscribe();
      mountedRef.current = false;
      activeScope.current = null;
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [fetchRatings, contentType, scopeKey]);

  return {
    summaries: visible.summaries,
    loading: visible.loading,
    error: visible.error,
    lastUpdated: visible.lastUpdated,
    refresh: fetchRatings,
    getRating,
  };
}

export default useAllRatings;

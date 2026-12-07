"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import type { RatingValue, RatingSummary } from "@/lib/ratings/rating-store";
import { publishRatingUpdate, subscribeToRatingUpdates } from "@/lib/ratings/rating-events";

interface RatingState {
  summary: RatingSummary | null;
  userRating: RatingValue | null;
  loading: boolean;
  error: string | null;
}

interface UseRatingOptions {
  contentType: "prompt" | "bundle" | "workflow" | "collection" | "skill";
  contentId: string;
  enabled?: boolean;
}

interface UseRatingReturn extends RatingState {
  rate: (value: RatingValue) => Promise<void>;
  remove: () => Promise<void>;
  refresh: () => Promise<void>;
}

const REQUEST_TIMEOUT_MS = 10_000;

function emptyState(loading: boolean): RatingState {
  return { summary: null, userRating: null, loading, error: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRating(value: unknown): value is RatingValue | null {
  return value === null || value === "up" || value === "down";
}

/** Do not confirm a mutation using a partial response or a different target. */
function readResponse(
  payload: Record<string, unknown>,
  target: Pick<UseRatingOptions, "contentType" | "contentId">,
  operation: RatingValue | null | undefined
): { summary: RatingSummary; userRating: RatingValue | null } {
  const summary = payload.summary;
  const invalid = () => new Error("Ratings could not be confirmed. Reload ratings and try again.");
  if (!isRecord(summary) || summary.contentType !== target.contentType || summary.contentId !== target.contentId) {
    throw invalid();
  }
  const { upvotes, downvotes, total, approvalRate, lastUpdated } = summary;
  if (
    typeof upvotes !== "number" || !Number.isSafeInteger(upvotes) || upvotes < 0 ||
    typeof downvotes !== "number" || !Number.isSafeInteger(downvotes) || downvotes < 0 ||
    typeof total !== "number" || !Number.isSafeInteger(total) || total !== upvotes + downvotes ||
    approvalRate !== (total === 0 ? 0 : Math.round((upvotes / total) * 100)) ||
    (lastUpdated !== null && (typeof lastUpdated !== "string" || !Number.isFinite(Date.parse(lastUpdated))))
  ) {
    throw invalid();
  }

  let userRating: unknown;
  if (operation === undefined) {
    userRating = payload.userRating;
  } else {
    if (payload.success !== true) throw invalid();
    if (operation === null) {
      if (payload.rating !== null) throw invalid();
      userRating = null;
    } else {
      if (!isRecord(payload.rating) || payload.rating.value !== operation) throw invalid();
      userRating = payload.rating.value;
    }
  }
  if (!isRating(userRating)) throw invalid();
  return { summary: summary as unknown as RatingSummary, userRating };
}

export function useRating({ contentType, contentId, enabled = true }: UseRatingOptions): UseRatingReturn {
  const targetKey = JSON.stringify([contentType, contentId]);
  const scopeKey = JSON.stringify([contentType, contentId, enabled]);
  const [state, setState] = useState<RatingState & { targetKey: string }>({
    ...emptyState(enabled),
    targetKey,
  });
  const mounted = useRef(false);
  const scope = useRef<string | null>(null);
  const activeRequest = useRef<{
    controller: AbortController;
    mutation: boolean;
  } | null>(null);

  // undefined reads, a value sets a vote, and null explicitly removes it.
  // An in-flight write is never superseded by a refresh or a second click.
  const requestRating = useCallback(async (operation?: RatingValue | null) => {
    if (!enabled || !mounted.current || scope.current !== scopeKey || activeRequest.current?.mutation) return;

    activeRequest.current?.controller.abort();
    const controller = new AbortController();
    const request = { controller, mutation: operation !== undefined };
    activeRequest.current = request;
    setState((previous) => ({
      ...(previous.targetKey === targetKey ? previous : emptyState(true)),
      targetKey,
      loading: true,
      error: null,
    }));

    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const timeout = setTimeout(() => {
      controller.abort(new DOMException("Ratings request timed out. Please reload ratings.", "TimeoutError"));
    }, REQUEST_TIMEOUT_MS);
    const isCurrent = () => mounted.current && scope.current === scopeKey && activeRequest.current === request;

    try {
      const params = new URLSearchParams({ contentType, contentId });
      const { response, decoded } = await Promise.race([
        (async () => {
          const response = operation === undefined
            ? await fetch(`/api/ratings?${params.toString()}`, {
              signal: controller.signal, cache: "no-store", credentials: "same-origin",
            })
            : await fetch("/api/ratings", {
              method: operation === null ? "DELETE" : "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "same-origin",
              signal: controller.signal,
              body: JSON.stringify({
                contentType, contentId,
                ...(operation === null ? {} : { value: operation }),
              }),
            });
          const decoded: unknown = await response.json().catch(() => null);
          return { response, decoded };
        })(),
        interrupted,
      ]);
      if (!isCurrent()) return;
      controller.signal.throwIfAborted();
      const payload = isRecord(decoded) ? decoded : {};
      if (!response.ok) {
        const message = typeof payload.message === "string" && payload.message.trim() ? payload.message
          : typeof payload.error === "string" && payload.error.trim() ? payload.error
            : operation === undefined ? "Failed to fetch rating" : "Unable to confirm your rating. Please reload ratings.";
        throw new Error(message);
      }

      const result = readResponse(payload, { contentType, contentId }, operation);
      setState({ ...result, targetKey, loading: false, error: null });
      if (operation !== undefined) publishRatingUpdate(result);
    } catch (error) {
      if (!isCurrent()) return;
      const reason: unknown = controller.signal.reason;
      const timedOut = reason instanceof Error && reason.name === "TimeoutError";
      if (controller.signal.aborted && !timedOut) return;
      setState((previous) => ({
        ...previous,
        loading: false,
        error: timedOut ? "Ratings request timed out. Please reload ratings."
          : error instanceof Error ? error.message : "Unable to load ratings. Please try again.",
      }));
    } finally {
      clearTimeout(timeout);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      if (activeRequest.current === request) activeRequest.current = null;
    }
  }, [contentType, contentId, enabled, scopeKey, targetKey]);

  const refresh = useCallback(() => requestRating(), [requestRating]);
  const rate = useCallback((value: RatingValue) => requestRating(value), [requestRating]);
  const remove = useCallback(() => requestRating(null), [requestRating]);

  useEffect(() => {
    mounted.current = true;
    scope.current = scopeKey;
    const unsubscribe = subscribeToRatingUpdates(({ summary, userRating }) => {
      if (!enabled || summary.contentType !== contentType || summary.contentId !== contentId) return;
      // A matching mutation receipt supersedes older reads in other consumers
      // (for example, the detail modal's separate approval display).
      const request = activeRequest.current;
      if (request?.mutation) return;
      activeRequest.current = null;
      request?.controller.abort();
      setState({ summary, userRating, targetKey, loading: false, error: null });
    });
    void refresh();
    return () => {
      unsubscribe();
      mounted.current = false;
      scope.current = null;
      const request = activeRequest.current;
      activeRequest.current = null;
      request?.controller.abort();
    };
  }, [refresh, scopeKey, enabled, contentType, contentId, targetKey]);

  // A navigation must never render the previous prompt's vote, even before
  // the new effect runs. Disabled consumers expose no personal rating state.
  const visible = enabled && state.targetKey === targetKey ? state : emptyState(enabled);
  return {
    summary: visible.summary,
    userRating: visible.userRating,
    loading: visible.loading,
    error: visible.error,
    rate,
    remove,
    refresh,
  };
}

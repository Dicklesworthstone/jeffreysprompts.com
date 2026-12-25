"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import type { Review, ReviewSummary, RatingContentType, ReviewSortBy } from "@/lib/reviews/review-store";
import { communityMutationError, ModerationRestrictionError } from "@/lib/moderation/moderation-client";

interface ReviewsState {
  reviews: Review[];
  summary: ReviewSummary | null;
  userReview: Review | null;
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
  loading: boolean;
  error: string | null;
  moderationRestricted: boolean;
}

interface UseReviewsOptions {
  contentType: RatingContentType;
  contentId: string;
  limit?: number;
  sortBy?: ReviewSortBy;
}

interface UseReviewsReturn extends ReviewsState {
  submitReview: (input: { rating: "up" | "down"; content: string; displayName?: string }) => Promise<boolean>;
  deleteReview: () => Promise<boolean>;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
}

export function useReviews({
  contentType,
  contentId,
  limit = 10,
  sortBy = "newest",
}: UseReviewsOptions): UseReviewsReturn {
  const [state, setState] = useState<ReviewsState>({
    reviews: [],
    summary: null,
    userReview: null,
    pagination: { total: 0, limit, offset: 0, hasMore: false },
    loading: true,
    error: null,
    moderationRestricted: false,
  });

  // Ref to track mounted state for safe state updates after async operations
  const mountedRef = useRef(true);

  const fetchReviews = useCallback(
    async (offset = 0, append = false, signal?: AbortSignal) => {
      const params = new URLSearchParams({
        contentType,
        contentId,
        limit: String(limit),
        offset: String(offset),
        sortBy,
      });

      try {
        const res = await fetch(`/api/reviews?${params.toString()}`, { signal });
        if (!res.ok) {
          const refusal = (await res.json().catch(() => null)) as { code?: unknown } | null;
          // Not an outage: the server was never given storage for reviews, so a retry cannot help.
          if (refusal?.code === "not_configured") {
            if (mountedRef.current) setState((prev) => ({ ...prev, loading: false, error: null }));
            return;
          }
          throw new Error("Failed to fetch reviews");
        }
        const data = await res.json();
        // Only update state if component is still mounted
        if (mountedRef.current) {
          setState((prev) => ({
            reviews: append ? [...prev.reviews, ...data.reviews] : data.reviews,
            summary: data.summary,
            userReview: data.userReview,
            pagination: data.pagination,
            loading: false,
            error: null,
            moderationRestricted: false,
          }));
        }
      } catch (err) {
        // Don't update state for aborted requests
        if (err instanceof Error && err.name === "AbortError") return;
        if (mountedRef.current) {
          setState((prev) => ({
            ...prev,
            loading: false,
            error: err instanceof Error ? err.message : "Unknown error",
            moderationRestricted: err instanceof ModerationRestrictionError,
          }));
        }
      }
    },
    [contentType, contentId, limit, sortBy]
  );

  const submitReview = useCallback(
    async (input: {
      rating: "up" | "down";
      content: string;
      displayName?: string;
    }): Promise<boolean> => {
      setState((prev) => ({ ...prev, loading: true, error: null, moderationRestricted: false }));

      try {
        const res = await fetch("/api/reviews", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contentType,
            contentId,
            ...input,
          }),
        });

        if (!res.ok) {
          const data: unknown = await res.json().catch(() => null);
          throw communityMutationError(res.status, data, "Failed to submit review");
        }

        const data = await res.json();
        setState((prev) => ({
          ...prev,
          reviews: data.isNew
            ? [data.review, ...prev.reviews]
            : prev.reviews.map((r) => (r.id === data.review.id ? data.review : r)),
          summary: data.summary,
          userReview: data.review,
          pagination: data.isNew
            ? {
                ...prev.pagination,
                total: prev.pagination.total + 1,
                offset: prev.pagination.offset + 1,
              }
            : prev.pagination,
          loading: false,
          error: null,
          moderationRestricted: false,
        }));
        return true;
      } catch (err) {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : "Unknown error",
          moderationRestricted: err instanceof ModerationRestrictionError,
        }));
        return false;
      }
    },
    [contentType, contentId]
  );

  const deleteReview = useCallback(async (): Promise<boolean> => {
    if (!state.userReview) return false;

    setState((prev) => ({ ...prev, loading: true, error: null, moderationRestricted: false }));

    try {
      const res = await fetch(`/api/reviews/${state.userReview.id}`, {
        method: "DELETE",
      });

      if (!res.ok) {
        let errorMessage = "Failed to delete review";
        try {
          const data = await res.json();
          errorMessage = data.error || errorMessage;
        } catch {
          // Response wasn't JSON, use default error
        }
        throw new Error(errorMessage);
      }

      const data = await res.json();
      setState((prev) => {
        const nextTotal = Math.max(0, prev.pagination.total - 1);
        const nextOffset = Math.max(0, prev.pagination.offset - 1);

        return {
          ...prev,
          reviews: prev.reviews.filter((r) => r.id !== prev.userReview?.id),
          summary: data.summary ?? prev.summary,
          userReview: null,
          pagination: {
            ...prev.pagination,
            total: nextTotal,
            offset: nextOffset,
            hasMore: nextTotal > nextOffset + prev.pagination.limit,
          },
          loading: false,
          error: null,
          moderationRestricted: false,
        };
      });
      return true;
    } catch (err) {
      setState((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : "Unknown error",
        moderationRestricted: err instanceof ModerationRestrictionError,
      }));
      return false;
    }
  }, [state.userReview]);

  const loadMore = useCallback(async () => {
    if (!state.pagination.hasMore || state.loading) return;
    await fetchReviews(state.pagination.offset + state.pagination.limit, true);
  }, [fetchReviews, state.pagination, state.loading]);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    fetchReviews(0, false, controller.signal);

    return () => {
      mountedRef.current = false;
      controller.abort();
    };
  }, [fetchReviews]);

  return {
    ...state,
    submitReview,
    deleteReview,
    loadMore,
    refresh: () => fetchReviews(0, false),
  };
}

// Hook for voting on reviews
interface UseReviewVoteOptions {
  reviewId: string;
}

interface UseReviewVoteReturn {
  userVote: { isHelpful: boolean } | null;
  review: Review | null;
  loading: boolean;
  error: string | null;
  moderationRestricted: boolean;
  vote: (isHelpful: boolean) => Promise<boolean>;
}

export function useReviewVote({ reviewId }: UseReviewVoteOptions): UseReviewVoteReturn {
  const [state, setState] = useState<{
    userVote: { isHelpful: boolean } | null;
    review: Review | null;
    loading: boolean;
    error: string | null;
    moderationRestricted: boolean;
  }>({
    userVote: null,
    review: null,
    loading: true,
    error: null,
    moderationRestricted: false,
  });

  // Ref to track mounted state for safe state updates after async operations
  const mountedRef = useRef(true);

  const fetchVote = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/reviews/${reviewId}/vote`, { signal });
      if (!res.ok) {
        throw new Error("Failed to fetch vote");
      }
      const data = await res.json();
      if (mountedRef.current) {
        setState({
          userVote: data.vote,
          review: null,
          loading: false,
          error: null,
          moderationRestricted: false,
        });
      }
    } catch (err) {
      // Don't update state for aborted requests
      if (err instanceof Error && err.name === "AbortError") return;
      if (mountedRef.current) {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : "Unknown error",
          moderationRestricted: err instanceof ModerationRestrictionError,
        }));
      }
    }
  }, [reviewId]);

  const vote = useCallback(
    async (isHelpful: boolean): Promise<boolean> => {
      setState((prev) => ({ ...prev, loading: true, error: null, moderationRestricted: false }));

      try {
        const res = await fetch(`/api/reviews/${reviewId}/vote`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isHelpful }),
        });

        if (!res.ok) {
          const data: unknown = await res.json().catch(() => null);
          throw communityMutationError(res.status, data, "Failed to submit vote");
        }

        const data = await res.json();
        setState({
          userVote: { isHelpful: data.vote.isHelpful },
          review: data.review ?? null,
          loading: false,
          error: null,
          moderationRestricted: false,
        });
        return true;
      } catch (err) {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : "Unknown error",
          moderationRestricted: err instanceof ModerationRestrictionError,
        }));
        return false;
      }
    },
    [reviewId]
  );

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    fetchVote(controller.signal);

    return () => {
      mountedRef.current = false;
      controller.abort();
    };
  }, [fetchVote]);

  return {
    ...state,
    vote,
  };
}

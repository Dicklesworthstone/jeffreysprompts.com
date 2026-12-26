/**
 * Tests for useAllRatings hook — bulk rating fetching
 */
import { renderHook, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { useAllRatings } from "./useAllRatings";
import { publishRatingUpdate } from "@/lib/ratings/rating-events";
import type { RatingContentType, RatingSummary } from "@/lib/ratings/rating-store";
import {
  setFetchMock,
  mockFetchSuccess,
  mockFetchNetworkError,
  fixtures,
} from "@/test-utils/fetch-fixtures";

const { allRatingsSummaries, allRatingsResponse } = fixtures;
const communitySummary: RatingSummary = {
  contentType: "community-prompt", contentId: "idea-wizard",
  upvotes: 3, downvotes: 1, total: 4, approvalRate: 75, lastUpdated: "2026-01-15T00:00:00Z",
};

describe("useAllRatings", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("starts in loading state", () => {
    setFetchMock(vi.fn().mockImplementation(() => new Promise(() => {})));
    const { result } = renderHook(() => useAllRatings());
    expect(result.current.loading).toBe(true);
    expect(result.current.summaries).toEqual({});
    expect(result.current.error).toBeNull();
  });

  it("fetches ratings on mount", async () => {
    const fetchMock = mockFetchSuccess(allRatingsResponse);
    setFetchMock(fetchMock);

    const { result } = renderHook(() => useAllRatings());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.summaries).toEqual(allRatingsSummaries);
    expect(result.current.error).toBeNull();
    expect(result.current.lastUpdated).toBe("2026-01-15T00:00:00Z");
  });

  it("calls correct API endpoint", async () => {
    const fetchMock = mockFetchSuccess({ summaries: {}, generated_at: "2026-01-15T00:00:00Z" });
    setFetchMock(fetchMock);

    renderHook(() => useAllRatings());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[0][0]).toBe("/api/ratings/summaries");
  });

  it("handles fetch error", async () => {
    const reply = Response.json({ error: "Ratings are unavailable" }, { status: 503 });
    setFetchMock(vi.fn().mockResolvedValue(reply));

    const { result } = renderHook(() => useAllRatings());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("Failed to fetch ratings");
    // An unread reply would keep its request open for as long as the page is.
    expect(reply.bodyUsed).toBe(true);
  });

  it("handles network error", async () => {
    setFetchMock(mockFetchNetworkError("Network error"));

    const { result } = renderHook(() => useAllRatings());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("Network error");
  });

  it("getRating returns summary for known content", async () => {
    setFetchMock(mockFetchSuccess(allRatingsResponse));

    const { result } = renderHook(() => useAllRatings());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.getRating("idea-wizard")).toEqual(allRatingsSummaries["idea-wizard"]);
  });

  it("getRating returns null for unknown content", async () => {
    setFetchMock(mockFetchSuccess(allRatingsResponse));

    const { result } = renderHook(() => useAllRatings());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.getRating("nonexistent")).toBeNull();
  });

  it("refresh triggers a new fetch", async () => {
    const fetchMock = mockFetchSuccess(allRatingsResponse);
    setFetchMock(fetchMock);

    const { result } = renderHook(() => useAllRatings());

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.refresh();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("updates prompt sorting/filtering summaries after confirmed votes and removes an empty summary", async () => {
    const fetchMock = mockFetchSuccess(allRatingsResponse);
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useAllRatings());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const updated = fixtures.ratingSummaryAfterUpvote;
    act(() => publishRatingUpdate({ summary: updated, userRating: "up" }));
    expect(result.current.getRating("idea-wizard")).toEqual(updated);
    expect(result.current.getRating("code-review-checklist")).toEqual(allRatingsSummaries["code-review-checklist"]);

    act(() => publishRatingUpdate({ summary: { ...updated, contentType: "workflow" }, userRating: "down" }));
    expect(result.current.getRating("idea-wizard")).toEqual(updated);
    act(() => publishRatingUpdate({
      summary: { ...updated, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null },
      userRating: null,
    }));
    expect(result.current.getRating("idea-wizard")).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps confirmed votes and removals when an older bulk read finishes later", async () => {
    const resolveRequests: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(
      () => new Promise<Response>((resolve) => resolveRequests.push(resolve)),
    );
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useAllRatings());
    const updated = fixtures.ratingSummaryAfterUpvote;
    act(() => publishRatingUpdate({ summary: updated, userRating: "up" }));
    await act(async () => {
      resolveRequests[0](new Response(JSON.stringify(allRatingsResponse)));
    });
    expect(result.current.getRating("idea-wizard")).toEqual(updated);
    expect(result.current.getRating("code-review-checklist")).toEqual(allRatingsSummaries["code-review-checklist"]);
    expect(result.current.loading).toBe(false);

    let refreshing!: Promise<void>;
    act(() => { refreshing = result.current.refresh(); });
    act(() => publishRatingUpdate({
      summary: { ...updated, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null },
      userRating: null,
    }));
    await act(async () => {
      const refreshUrl = new URL(fetchMock.mock.calls[1][0], "http://localhost");
      resolveRequests[1](new Response(JSON.stringify({
        ...allRatingsResponse, refresh_nonce: refreshUrl.searchParams.get("_refresh"),
      })));
      await refreshing;
    });
    expect(result.current.getRating("idea-wizard")).toBeNull();
    expect(result.current.getRating("code-review-checklist")).toEqual(allRatingsSummaries["code-review-checklist"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preserves confirmed counts and final removal when a subsequent refresh receives an older edge snapshot", async () => {
    const cached = {
      ...allRatingsResponse,
      generated_at: "2026-01-15T00:00:00Z",
    };
    const updated = { ...fixtures.ratingSummaryAfterUpvote, lastUpdated: "2026-01-15T00:01:00Z" };
    const fresh = (url: string, summaries: typeof allRatingsSummaries) => ({
      ok: true,
      json: async () => ({
        summaries, generated_at: "2026-01-15T00:04:00Z",
        refresh_nonce: new URL(url, "http://localhost").searchParams.get("_refresh"),
      }),
    });
    const withoutPrompt = { "code-review-checklist": allRatingsSummaries["code-review-checklist"] };
    const externalVote = { ...updated, upvotes: 7, total: 8, approvalRate: 88, lastUpdated: "2026-01-15T00:03:00Z" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => cached })
      .mockResolvedValueOnce({ ok: true, json: async () => cached })
      .mockImplementationOnce((url: string) => fresh(url, { ...allRatingsSummaries, "idea-wizard": updated }))
      .mockResolvedValueOnce({ ok: true, json: async () => cached })
      .mockImplementationOnce((url: string) => fresh(url, withoutPrompt))
      .mockImplementationOnce((url: string) => fresh(url, { ...allRatingsSummaries, "idea-wizard": externalVote }));
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useAllRatings());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => publishRatingUpdate({ summary: updated, userRating: "up" }));
    await act(async () => { await result.current.refresh(); });
    expect(result.current.getRating("idea-wizard")).toEqual(updated);
    expect(result.current.error).toContain("could not be refreshed");
    await act(async () => { await result.current.refresh(); });
    expect(result.current.getRating("idea-wizard")).toEqual(updated);
    expect(result.current.error).toBeNull();

    act(() => publishRatingUpdate({
      summary: { ...updated, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null },
      userRating: null,
    }));
    await act(async () => { await result.current.refresh(); });
    expect(result.current.getRating("idea-wizard")).toBeNull();
    expect(result.current.error).toContain("could not be refreshed");
    await act(async () => { await result.current.refresh(); });
    expect(result.current.getRating("idea-wizard")).toBeNull();
    expect(result.current.error).toBeNull();
    await act(async () => { await result.current.refresh(); });
    expect(result.current.getRating("idea-wizard")).toEqual(externalVote);

    const nonces = fetchMock.mock.calls.slice(1).map(([url]) => new URL(url, "http://localhost").searchParams.get("_refresh"));
    expect(nonces.every((nonce) => nonce !== null)).toBe(true);
    expect(new Set(nonces).size).toBe(5);
  });

  it("scopes requests and confirmed votes to community prompts even when curated IDs overlap", async () => {
    let resolveRead!: (response: Response) => void;
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(
      () => new Promise<Response>((resolve) => { resolveRead = resolve; }),
    );
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useAllRatings({ contentType: "community-prompt" }));
    expect(new URL(fetchMock.mock.calls[0][0], "http://localhost").searchParams.get("contentType")).toBe("community-prompt");
    act(() => publishRatingUpdate({ summary: communitySummary, userRating: "up" }));
    act(() => publishRatingUpdate({ summary: fixtures.ratingSummaryAfterUpvote, userRating: "up" }));
    expect(result.current.getRating("idea-wizard")).toEqual(communitySummary);

    await act(async () => resolveRead(new Response(JSON.stringify({
      summaries: {}, generated_at: "2026-01-15T00:00:00Z",
    }))));
    expect(result.current.getRating("idea-wizard")).toEqual(communitySummary);
    act(() => publishRatingUpdate({
      summary: { ...communitySummary, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null },
      userRating: null,
    }));
    expect(result.current.getRating("idea-wizard")).toBeNull();
  });

  it("hides the previous catalog immediately and ignores its late response when the scope changes", async () => {
    const pending: Array<{ resolve: (response: Response) => void; signal?: AbortSignal | null }> = [];
    setFetchMock(vi.fn((_url: string, options?: RequestInit) => new Promise<Response>((resolve) => {
      pending.push({ resolve, signal: options?.signal });
    })));
    const { result, rerender } = renderHook(({ contentType }: { contentType: RatingContentType }) => useAllRatings({ contentType }), {
      initialProps: { contentType: "prompt" },
    });
    await act(async () => pending[0].resolve(new Response(JSON.stringify(allRatingsResponse))));
    expect(result.current.getRating("idea-wizard")).toEqual(allRatingsSummaries["idea-wizard"]);
    let oldRefresh!: Promise<void>;
    act(() => { oldRefresh = result.current.refresh(); });
    rerender({ contentType: "community-prompt" });
    expect(result.current.getRating("idea-wizard")).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(pending[1].signal?.aborted).toBe(true);
    await act(async () => {
      pending[1].resolve(new Response(JSON.stringify(allRatingsResponse)));
      await oldRefresh;
    });
    expect(result.current.summaries).toEqual({});
    await act(async () => pending[2].resolve(new Response(JSON.stringify({
      summaries: { "idea-wizard": communitySummary }, generated_at: "2026-01-15T00:01:00Z",
    }))));
    expect(result.current.getRating("idea-wizard")).toEqual(communitySummary);
  });

  it("requests a fresh community snapshot on remount so a detail-page vote is visible on return", async () => {
    let current = communitySummary;
    const fetchMock = vi.fn(async (url: string) => {
      const params = new URL(url, "http://localhost").searchParams;
      const nonce = params.get("_refresh");
      return new Response(JSON.stringify({
        summaries: { "idea-wizard": nonce ? current : communitySummary },
        generated_at: "2026-01-15T00:00:00Z", refresh_nonce: nonce,
      }));
    });
    setFetchMock(fetchMock);
    const options = { contentType: "community-prompt" as const, fresh: true };
    const first = renderHook(() => useAllRatings(options));
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    first.unmount();
    current = { ...communitySummary, upvotes: 4, total: 5, approvalRate: 80 };
    const next = renderHook(() => useAllRatings(options));
    await waitFor(() => expect(next.result.current.loading).toBe(false));
    expect(next.result.current.getRating("idea-wizard")).toEqual(current);
    const queries = fetchMock.mock.calls.map(([url]) => new URL(url, "http://localhost").searchParams);
    expect(queries.every((params) => params.get("contentType") === "community-prompt" && params.has("_refresh"))).toBe(true);
    expect(queries[0].get("_refresh")).not.toBe(queries[1].get("_refresh"));
  });

  it("reports an unavailable snapshot instead of accepting a different catalog's same-named prompt", async () => {
    setFetchMock(mockFetchSuccess(allRatingsResponse));
    const { result } = renderHook(() => useAllRatings({ contentType: "community-prompt" }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain("could not be loaded");
    expect(result.current.getRating("idea-wizard")).toBeNull();
  });

  it("loads fresh community votes across remounts and keeps curated updates separate", async () => {
    const community = { ...fixtures.ratingSummary, contentType: "community-prompt" as const, contentId: "comm-2" };
    let summaries = { [community.contentId]: community };
    const fetchMock = vi.fn(async (url: string) => {
      const params = new URL(url, "http://localhost").searchParams;
      expect(params.get("contentType")).toBe("community-prompt");
      expect(params.get("_refresh")).toBeTruthy();
      return Response.json({ summaries, generated_at: "2026-01-15T00:00:00Z", refresh_nonce: params.get("_refresh") });
    });
    setFetchMock(fetchMock);
    const first = renderHook(() => useAllRatings({ contentType: "community-prompt", fresh: true }));
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(first.result.current.getRating("comm-2")).toEqual(community);
    act(() => publishRatingUpdate({ summary: { ...community, contentType: "prompt", total: 0 }, userRating: null }));
    expect(first.result.current.getRating("comm-2")).toEqual(community);
    act(() => publishRatingUpdate({
      summary: { ...community, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null }, userRating: null,
    }));
    expect(first.result.current.getRating("comm-2")).toBeNull();
    first.unmount();

    summaries = {};
    const returned = renderHook(() => useAllRatings({ contentType: "community-prompt", fresh: true }));
    await waitFor(() => expect(returned.result.current.loading).toBe(false));
    expect(returned.result.current.getRating("comm-2")).toBeNull();
    expect(returned.result.current.error).toBeNull();
    const nonces = fetchMock.mock.calls.map(([url]) => new URL(url, "http://localhost").searchParams.get("_refresh"));
    expect(new Set(nonces).size).toBe(2);

    summaries = { [community.contentId]: community };
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(returned.result.current.getRating("comm-2")).toEqual(community));
  });

  it.each([
    { generated_at: "2026-01-15T00:00:00Z" },
    { summaries: [], generated_at: "2026-01-15T00:00:00Z" },
    { summaries: { "comm-2": { ...fixtures.ratingSummary, contentId: "comm-2" } }, generated_at: "2026-01-15T00:00:00Z" },
    { summaries: { "comm-2": { ...fixtures.ratingSummary, contentType: "community-prompt", contentId: "comm-2", total: 0 } }, generated_at: "2026-01-15T00:00:00Z" },
  ])("does not present malformed or mis-scoped community responses as an empty rating snapshot: %j", async (payload) => {
    setFetchMock(vi.fn(async (url: string) => Response.json({
      ...payload, refresh_nonce: new URL(url, "http://localhost").searchParams.get("_refresh"),
    })));
    const { result } = renderHook(() => useAllRatings({ contentType: "community-prompt", fresh: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.lastUpdated).toBeNull();
    expect(result.current.error).toContain("could not be loaded");
  });

  it("clears another content type's snapshot and rejects its late response when the scope changes", async () => {
    const pending: Array<{ url: string; resolve: (response: Response) => void }> = [];
    setFetchMock(vi.fn((url: string) => new Promise<Response>(resolve => pending.push({ url, resolve }))));
    const view = renderHook(({ community }) => useAllRatings({ contentType: community ? "community-prompt" : "prompt", fresh: community }), {
      initialProps: { community: false },
    });
    view.rerender({ community: true });
    expect(view.result.current.loading).toBe(true);
    expect(view.result.current.summaries).toEqual({});
    await act(async () => pending[0].resolve(Response.json(allRatingsResponse)));
    expect(view.result.current.summaries).toEqual({});
    await act(async () => pending[1].resolve(Response.json({
      summaries: {}, generated_at: "2026-01-15T00:00:00Z",
      refresh_nonce: new URL(pending[1].url, "http://localhost").searchParams.get("_refresh"),
    })));
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBeNull();
  });
});

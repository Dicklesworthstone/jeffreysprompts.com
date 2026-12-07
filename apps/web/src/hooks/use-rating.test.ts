/**
 * Unit tests for useRating hook
 * @module hooks/use-rating.test
 */

import { renderHook, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRating } from "./use-rating";
import {
  setFetchMock,
  mockFetchSuccess,
  mockFetchError,
  mockFetchPending,
  fixtures,
} from "@/test-utils/fetch-fixtures";

const { ratingSummary, ratingGetResponse } = fixtures;
const ratingPostResponse = { ...fixtures.ratingPostResponse, success: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function response(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { "Content-Type": "application/json" },
  });
}

describe("useRating", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("starts with loading state", () => {
    setFetchMock(mockFetchPending());
    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );
    expect(result.current.loading).toBe(true);
    expect(result.current.summary).toBeNull();
    expect(result.current.userRating).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("fetches rating on mount", async () => {
    const fetchMock = mockFetchSuccess({ ...ratingGetResponse, userRating: "up" });
    setFetchMock(fetchMock);

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.summary).toEqual(ratingSummary);
    expect(result.current.userRating).toBe("up");
    expect(result.current.error).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain("/api/ratings?");
    expect(fetchMock.mock.calls[0][0]).toContain("contentType=prompt");
    expect(fetchMock.mock.calls[0][0]).toContain("contentId=idea-wizard");
  });

  it("sets error on fetch failure", async () => {
    setFetchMock(mockFetchError(500, { error: "Server error" }));

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("Server error");
  });

  it("handles network error", async () => {
    setFetchMock(vi.fn().mockRejectedValue(new Error("Network failure")));

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("Network failure");
  });

  it("submits a rating via rate()", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(ratingGetResponse),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(ratingPostResponse),
      });
    setFetchMock(fetchMock);

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.rate("up");
    });

    expect(result.current.userRating).toBe("up");
    expect(result.current.summary?.upvotes).toBe(6);
    expect(result.current.error).toBeNull();

    const postCall = fetchMock.mock.calls[1];
    expect(postCall[0]).toBe("/api/ratings");
    expect(postCall[1].method).toBe("POST");
  });

  it("sets error when rate() fails", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(ratingGetResponse),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ error: "Already rated" }),
      });
    setFetchMock(fetchMock);

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.rate("up");
    });

    expect(result.current.error).toBe("Already rated");
  });

  it("preserves previous state on rate() error", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ...ratingGetResponse, userRating: "up" }),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ error: "Oops" }),
      });
    setFetchMock(fetchMock);

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.rate("down");
    });

    expect(result.current.summary).toEqual(ratingSummary);
    expect(result.current.userRating).toBe("up");
    expect(result.current.error).toBe("Oops");
  });

  it("refresh triggers new fetch", async () => {
    const fetchMock = mockFetchSuccess(ratingGetResponse);
    setFetchMock(fetchMock);

    const { result } = renderHook(() =>
      useRating({ contentType: "prompt", contentId: "idea-wizard" })
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.refresh();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sets, changes, removes, and reloads the same visitor's vote", async () => {
    const downSummary = { ...ratingSummary, downvotes: 2, total: 7, approvalRate: 71 };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      .mockResolvedValueOnce(response(ratingPostResponse))
      .mockResolvedValueOnce(response({ success: true, rating: { value: "down" }, summary: downSummary }))
      .mockResolvedValueOnce(response({ success: true, rating: null, summary: ratingSummary }))
      .mockResolvedValueOnce(response(ratingGetResponse));
    setFetchMock(fetchMock);

    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.rate("up"); });
    expect(result.current.userRating).toBe("up");
    await act(async () => { await result.current.rate("down"); });
    expect(result.current.userRating).toBe("down");
    expect(result.current.summary).toEqual(downSummary);
    await act(async () => { await result.current.remove(); });
    expect(result.current.userRating).toBeNull();
    expect(result.current.summary).toEqual(ratingSummary);
    expect(result.current.error).toBeNull();

    const deletion = fetchMock.mock.calls[3][1] as RequestInit;
    expect(deletion.method).toBe("DELETE");
    expect(JSON.parse(deletion.body as string)).toEqual({ contentType: "prompt", contentId: "idea-wizard" });
    await act(async () => { await result.current.refresh(); });
    expect(result.current.userRating).toBeNull();
    expect(fetchMock.mock.calls[4][1]).toMatchObject({ cache: "no-store", credentials: "same-origin" });
  });

  it("keeps the last confirmed vote when removal cannot be confirmed", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ ...ratingGetResponse, userRating: "up" }))
      .mockResolvedValueOnce(response({ error: "Ratings are temporarily unavailable." }, 503));
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.remove(); });
    expect(result.current.userRating).toBe("up");
    expect(result.current.summary).toEqual(ratingSummary);
    expect(result.current.error).toBe("Ratings are temporarily unavailable.");
  });

  it("does not let a late read overwrite a newly submitted vote", async () => {
    const oldRead = deferred<Response>();
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => oldRead.promise)
      .mockResolvedValueOnce(response(ratingPostResponse));
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));

    await act(async () => { await result.current.rate("up"); });
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(result.current.userRating).toBe("up");
    await act(async () => { oldRead.resolve(response(ratingGetResponse)); });
    expect(result.current.userRating).toBe("up");
    expect(result.current.summary?.upvotes).toBe(6);
  });

  it("cancels old reads and never shows a previous prompt's vote after navigation", async () => {
    const oldRead = deferred<Response>();
    const nextSummary = { ...ratingSummary, contentId: "readme-reviser" };
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => oldRead.promise)
      .mockResolvedValueOnce(response({ summary: nextSummary, userRating: "down" }));
    setFetchMock(fetchMock);
    const { result, rerender } = renderHook(
      ({ id }) => useRating({ contentType: "prompt", contentId: id }),
      { initialProps: { id: "idea-wizard" } },
    );
    rerender({ id: "readme-reviser" });
    expect(result.current.userRating).toBeNull();
    expect(result.current.summary).toBeNull();
    await waitFor(() => expect(result.current.userRating).toBe("down"));
    await act(async () => {
      oldRead.resolve(response({ ...ratingGetResponse, userRating: "up" }));
    });
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(result.current.summary).toEqual(nextSummary);
    expect(result.current.userRating).toBe("down");
  });

  it("ignores a previous prompt's mutation response after navigation", async () => {
    const mutation = deferred<Response>();
    const nextSummary = { ...ratingSummary, contentId: "readme-reviser" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      .mockImplementationOnce(() => mutation.promise)
      .mockResolvedValueOnce(response({ summary: nextSummary, userRating: "down" }));
    setFetchMock(fetchMock);
    const { result, rerender } = renderHook(
      ({ id }) => useRating({ contentType: "prompt", contentId: id }),
      { initialProps: { id: "idea-wizard" } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    let pending!: Promise<void>;
    act(() => { pending = result.current.rate("up"); });
    rerender({ id: "readme-reviser" });
    await waitFor(() => expect(result.current.summary?.contentId).toBe("readme-reviser"));
    await act(async () => {
      mutation.resolve(response(ratingPostResponse));
      await pending;
    });
    expect((fetchMock.mock.calls[1][1] as RequestInit).signal?.aborted).toBe(true);
    expect(result.current.userRating).toBe("down");
    expect(result.current.summary).toEqual(nextSummary);
  });

  it("serializes writes and does not refresh over an in-flight mutation", async () => {
    const mutation = deferred<Response>();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      .mockImplementationOnce(() => mutation.promise);
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.rate("up");
      await result.current.rate("down");
      await result.current.remove();
      await result.current.refresh();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(true);
    await act(async () => {
      mutation.resolve(response(ratingPostResponse));
      await pending;
    });
    expect(result.current.userRating).toBe("up");
  });

  it("does not confirm malformed mutation responses", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      // A 200 status alone is not a receipt: success and rating must be present.
      .mockResolvedValueOnce(response({ summary: fixtures.ratingSummaryAfterUpvote }));
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.rate("up"); });
    expect(result.current.userRating).toBeNull();
    expect(result.current.summary).toEqual(ratingSummary);
    expect(result.current.error).toContain("could not be confirmed");
  });

  it("rejects rating summaries for a different target", async () => {
    setFetchMock(vi.fn().mockResolvedValue(response({
      summary: { ...ratingSummary, contentId: "readme-reviser" }, userRating: "up",
    })));
    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.summary).toBeNull();
    expect(result.current.userRating).toBeNull();
    expect(result.current.error).toContain("could not be confirmed");
  });

  it("exposes a retryable timeout even when a fetch promise ignores cancellation", async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(() => undefined))
      .mockResolvedValueOnce(response(ratingGetResponse));
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toContain("timed out");
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.error).toBeNull();
    expect(result.current.summary).toEqual(ratingSummary);
  });

  it("cancels requests on unmount", async () => {
    const fetchMock = mockFetchPending();
    setFetchMock(fetchMock);
    const { unmount } = renderHook(() => useRating({ contentType: "prompt", contentId: "idea-wizard" }));
    unmount();
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
  });

  it("does not read or mutate ratings while disabled", async () => {
    const fetchMock = vi.fn();
    setFetchMock(fetchMock);
    const { result } = renderHook(() => useRating({
      contentType: "prompt", contentId: "idea-wizard", enabled: false,
    }));
    expect(result.current.loading).toBe(false);
    await act(async () => {
      await result.current.rate("up");
      await result.current.remove();
      await result.current.refresh();
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shares confirmed changes and removal with a separate consumer without a stale read overwriting them", async () => {
    const oldRead = deferred<Response>();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      .mockImplementationOnce(() => oldRead.promise)
      .mockResolvedValueOnce(response(ratingPostResponse))
      .mockResolvedValueOnce(response({ success: true, rating: null, summary: ratingSummary }));
    setFetchMock(fetchMock);
    const { result } = renderHook(() => ({
      button: useRating({ contentType: "prompt", contentId: "idea-wizard" }),
      display: useRating({ contentType: "prompt", contentId: "idea-wizard" }),
    }));
    await waitFor(() => expect(result.current.button.loading).toBe(false));
    expect(result.current.display.loading).toBe(true);
    await act(async () => { await result.current.button.rate("up"); });
    expect(result.current.display.userRating).toBe("up");
    expect(result.current.display.summary).toEqual(fixtures.ratingSummaryAfterUpvote);
    expect(result.current.display.loading).toBe(false);
    expect((fetchMock.mock.calls[1][1] as RequestInit).signal?.aborted).toBe(true);
    await act(async () => { oldRead.resolve(response(ratingGetResponse)); });
    expect(result.current.display.userRating).toBe("up");
    await act(async () => { await result.current.button.remove(); });
    expect(result.current.display.userRating).toBeNull();
    expect(result.current.display.summary).toEqual(ratingSummary);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("isolates rating updates by content type, ID, and enabled state", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return response(ratingPostResponse);
      const params = new URL(url, "http://localhost").searchParams;
      return response({
        summary: { ...ratingSummary, contentType: params.get("contentType"), contentId: params.get("contentId") },
        userRating: null,
      });
    });
    setFetchMock(fetchMock);
    const { result } = renderHook(() => ({
      button: useRating({ contentType: "prompt", contentId: "idea-wizard" }),
      otherPrompt: useRating({ contentType: "prompt", contentId: "readme-reviser" }),
      workflow: useRating({ contentType: "workflow", contentId: "idea-wizard" }),
      disabled: useRating({ contentType: "prompt", contentId: "idea-wizard", enabled: false }),
    }));
    await waitFor(() => expect(result.current.workflow.loading).toBe(false));
    await act(async () => { await result.current.button.rate("up"); });
    expect(result.current.button.userRating).toBe("up");
    expect(result.current.otherPrompt.userRating).toBeNull();
    expect(result.current.otherPrompt.summary?.upvotes).toBe(ratingSummary.upvotes);
    expect(result.current.workflow.userRating).toBeNull();
    expect(result.current.workflow.summary?.upvotes).toBe(ratingSummary.upvotes);
    expect(result.current.disabled.summary).toBeNull();
    expect(result.current.disabled.userRating).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

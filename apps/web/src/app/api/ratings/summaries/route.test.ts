/**
 * Tests for GET /api/ratings/summaries
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";
import * as ratingStore from "@/lib/ratings/rating-store";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows } from "@jeffreysprompts/core/prompts/workflows";

function makeRequest(params = ""): NextRequest {
  const url = `http://localhost/api/ratings/summaries${params ? `?${params}` : ""}`;
  return new NextRequest(url);
}

describe("GET /api/ratings/summaries", () => {
  beforeEach(() => {
    (globalThis as unknown as Record<string, unknown>)["__jfp_rating_store__"] = undefined;
  });

  afterEach(() => vi.restoreAllMocks());

  it("returns summaries object and generated_at", async () => {
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(typeof data.summaries).toBe("object");
    expect(data.generated_at).toBeDefined();
  });

  it("defaults to prompt content type", async () => {
    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
  });

  it("accepts explicit contentType=prompt", async () => {
    const res = await GET(makeRequest("contentType=prompt"));
    expect(res.status).toBe(200);
  });

  it("returns 400 for invalid content type", async () => {
    const res = await GET(makeRequest("contentType=invalid"));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Invalid");
  });

  it("sets cache headers", async () => {
    const res = await GET(makeRequest());
    const cacheControl = res.headers.get("cache-control");
    expect(cacheControl).toContain("s-maxage=30");
  });

  it("echoes a unique refresh receipt and bypasses caching after a vote changes", async () => {
    const contentId = prompts[0].id;
    const refreshNonce = crypto.randomUUID();
    await ratingStore.submitRating({ contentType: "prompt", contentId, userId: "reader", value: "up" });
    const response = await GET(makeRequest(`_refresh=${refreshNonce}`));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      refresh_nonce: refreshNonce,
      summaries: { [contentId]: { upvotes: 1, total: 1 } },
    });

    await ratingStore.removeRating({ contentType: "prompt", contentId, userId: "reader" });
    const nextNonce = crypto.randomUUID();
    const afterRemoval = await GET(makeRequest(`_refresh=${nextNonce}`));
    expect(await afterRemoval.json()).toMatchObject({ refresh_nonce: nextNonce, summaries: {} });
  });

  it("rejects malformed refresh receipts without caching or echoing them", async () => {
    const response = await GET(makeRequest("_refresh=invalid"));
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await response.json()).refresh_nonce).toBeUndefined();
  });

  it.each([
    ["prompt", prompts[0].id], ["bundle", bundles[0].id], ["workflow", workflows[0].id],
  ] as const)("returns real %s summaries and omits unrated content", async (contentType, contentId) => {
    await ratingStore.submitRating({ contentType, contentId, userId: "reader", value: "up" });
    const batch = vi.spyOn(ratingStore, "getRatingSummaries");
    const response = await GET(makeRequest(`contentType=${contentType}`));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(Object.keys(data.summaries)).toEqual([contentId]);
    expect(data.summaries[contentId]).toMatchObject({ contentType, contentId, upvotes: 1, downvotes: 0, total: 1 });
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("returns a retryable uncached 503 instead of an empty or partial ranking on backend failure", async () => {
    vi.spyOn(ratingStore, "getRatingSummaries").mockRejectedValue(new ratingStore.RatingStoreUnavailableError());
    const response = await GET(makeRequest());
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
    const data = await response.json();
    expect(data.error).toContain("temporarily unavailable");
    expect(data.summaries).toBeUndefined();
  });
});

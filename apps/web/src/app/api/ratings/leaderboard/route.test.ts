/**
 * Unit tests for /api/ratings/leaderboard route (GET)
 * @module api/ratings/leaderboard/route.test
 *
 * Uses the real prompt registry and rating store. Backend failures alone are simulated.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import * as ratingStore from "@/lib/ratings/rating-store";

// Use real prompt IDs from the registry
const PROMPT_IDS = prompts.map((p) => p.id);
const HIGH_RATED_ID = PROMPT_IDS[0]; // Will get 100% approval
const MED_RATED_ID = PROMPT_IDS[1];  // Will get 70% approval

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(url: string): NextRequest {
  return new NextRequest(url);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("/api/ratings/leaderboard GET", () => {
  beforeEach(async () => {
    (globalThis as unknown as Record<string, unknown>)["__jfp_rating_store__"] = undefined;
    for (let index = 0; index < 10; index++) {
      await ratingStore.submitRating({ contentType: "prompt", contentId: HIGH_RATED_ID, userId: `reader-${index}`, value: "up" });
      await ratingStore.submitRating({ contentType: "prompt", contentId: MED_RATED_ID, userId: `reader-${index}`, value: index < 7 ? "up" : "down" });
    }
  });

  afterEach(() => vi.restoreAllMocks());

  it("returns leaderboard sorted by approval rate", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard"));
    const data = await res.json();

    expect(res.status).toBe(200);
    // Only prompts with >= minVotes(1) qualify: HIGH_RATED and MED_RATED have 10 votes
    // UNRATED has 0 votes, all other prompts default to 0 votes
    expect(data.entries).toHaveLength(2);
    expect(data.entries[0].prompt.id).toBe(HIGH_RATED_ID); // 100% approval
    expect(data.entries[1].prompt.id).toBe(MED_RATED_ID);  // 70% approval
  });

  it("includes generated_at timestamp", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard"));
    const data = await res.json();
    expect(data.generated_at).toBeTruthy();
    expect(new Date(data.generated_at).getTime()).not.toBeNaN();
  });

  it("respects limit parameter", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?limit=1"));
    const data = await res.json();
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0].prompt.id).toBe(HIGH_RATED_ID);
  });

  it("clamps limit to max 50", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?limit=999"));
    const data = await res.json();
    // Should still return results (just clamped, not error)
    expect(res.status).toBe(200);
    expect(data.entries.length).toBeLessThanOrEqual(50);
  });

  it("clamps limit to min 1", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?limit=0"));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.entries.length).toBeGreaterThanOrEqual(1);
  });

  it("handles non-numeric limit gracefully", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?limit=abc"));
    const data = await res.json();
    expect(res.status).toBe(200);
    // Should fall back to default 10
    expect(data.entries).toBeDefined();
  });

  it("respects minVotes filter", async () => {
    // HIGH_RATED and MED_RATED have 10 total each, all others have 0
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?minVotes=10"));
    const data = await res.json();
    expect(data.entries).toHaveLength(2);
  });

  it("filters out prompts below minVotes threshold", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?minVotes=100"));
    const data = await res.json();
    expect(data.entries).toHaveLength(0);
  });

  it("sets cache control headers", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard"));
    expect(res.headers.get("Cache-Control")).toContain("s-maxage=60");
    expect(res.headers.get("Cache-Control")).toContain("stale-while-revalidate=120");
  });

  it("includes both prompt and rating data in entries", async () => {
    const res = await GET(makeRequest("http://localhost/api/ratings/leaderboard?limit=1"));
    const data = await res.json();
    const entry = data.entries[0];
    expect(entry.prompt).toBeDefined();
    expect(entry.prompt.id).toBe(HIGH_RATED_ID);
    expect(entry.prompt.title).toBe(prompts[0].title);
    expect(entry.rating).toBeDefined();
    expect(entry.rating.approvalRate).toBe(100);
    expect(entry.rating.total).toBe(10);
  });

  it("reads the catalog in one batch and uses vote totals to break approval ties", async () => {
    await ratingStore.submitRating({ contentType: "prompt", contentId: PROMPT_IDS[2], userId: "reader", value: "up" });
    const batch = vi.spyOn(ratingStore, "getRatingSummaries");
    const response = await GET(makeRequest("http://localhost/api/ratings/leaderboard"));
    const data = await response.json();
    expect(data.entries.map((entry: { prompt: { id: string } }) => entry.prompt.id)).toEqual([
      HIGH_RATED_ID, PROMPT_IDS[2], MED_RATED_ID,
    ]);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith(prompts.map((prompt) => ({ contentType: "prompt", contentId: prompt.id })));
  });

  it("returns an uncached retryable 503 instead of reporting an empty leaderboard on backend failure", async () => {
    vi.spyOn(ratingStore, "getRatingSummaries").mockRejectedValue(new ratingStore.RatingStoreUnavailableError());
    const response = await GET(makeRequest("http://localhost/api/ratings/leaderboard"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
    const data = await response.json();
    expect(data.error).toContain("temporarily unavailable");
    expect(data.entries).toBeUndefined();
  });
});

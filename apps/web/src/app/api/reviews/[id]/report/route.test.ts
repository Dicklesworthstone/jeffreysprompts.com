/**
 * Unit tests for /api/reviews/[id]/report route (POST)
 * @module api/reviews/[id]/report/route.test
 */

import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { POST as createReview } from "../../route";
import { getReviewById, submitReview } from "@/lib/reviews/review-store";
import { USER_ID_COOKIE_NAME, createUserIdCookieValue } from "@/lib/user-id";

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clearStore() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g["__jfp_review_store__"];
}

function getHeaderValue(
  headers: NextRequestInit["headers"],
  name: string
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return found ? found[1] : null;
  }
  return (headers as Record<string, string>)[name] ?? null;
}

function makeRequest(url: string, init?: NextRequestInit): NextRequest {
  const request = new NextRequest(url, init);
  const cookieHeader = getHeaderValue(init?.headers, "cookie");
  if (cookieHeader) {
    for (const part of cookieHeader.split(";").map((s) => s.trim())) {
      if (!part) continue;
      const i = part.indexOf("=");
      if (i <= 0) continue;
      request.cookies.set(part.slice(0, i), part.slice(i + 1));
    }
  }
  return request;
}

function makeContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

const authorCookie = `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("review-author")}`;
const reporterCookie = `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("reporter-1")}`;

async function seedReview(): Promise<string> {
  const req = makeRequest("http://localhost/api/reviews", {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie: authorCookie },
    body: JSON.stringify({
      contentType: "prompt",
      contentId: "p1",
      rating: "up",
      content: "A review that might get reported for testing.",
      displayName: "Author",
    }),
  });
  const res = await createReview(req);
  const data = await res.json();
  return data.review.id as string;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("/api/reviews/[id]/report", () => {
  beforeEach(() => {
    clearStore();
  });

  it("reports a review successfully", async () => {
    const reviewId = await seedReview();
    const req = makeRequest(`http://localhost/api/reviews/${reviewId}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: reporterCookie },
      body: JSON.stringify({ reason: "Inappropriate content" }),
    });
    const res = await POST(req, makeContext(reviewId));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.message).toContain("report");
  });

  it("reports without a reason (optional)", async () => {
    const reviewId = await seedReview();
    const req = makeRequest(`http://localhost/api/reviews/${reviewId}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: reporterCookie },
      body: JSON.stringify({}),
    });
    const res = await POST(req, makeContext(reviewId));
    expect(res.status).toBe(200);
  });

  it("returns 400 for already-reported review", async () => {
    const reviewId = await seedReview();
    // Report once
    await POST(
      makeRequest(`http://localhost/api/reviews/${reviewId}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: reporterCookie },
        body: JSON.stringify({ reason: "spam" }),
      }),
      makeContext(reviewId)
    );

    // Report again
    const res = await POST(
      makeRequest(`http://localhost/api/reviews/${reviewId}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: reporterCookie },
        body: JSON.stringify({ reason: "still spam" }),
      }),
      makeContext(reviewId)
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("already reported");
  });

  it("prevents self-reporting", async () => {
    const reviewId = await seedReview();
    const req = makeRequest(`http://localhost/api/reviews/${reviewId}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: authorCookie },
      body: JSON.stringify({ reason: "I want to report my own" }),
    });
    const res = await POST(req, makeContext(reviewId));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("own review");
  });

  it("returns 404 for nonexistent review", async () => {
    const req = makeRequest("http://localhost/api/reviews/nope/report", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: reporterCookie },
      body: JSON.stringify({ reason: "test" }),
    });
    const res = await POST(req, makeContext("nope"));
    expect(res.status).toBe(404);
  });

  it("limits reports from a client that resets its anonymous cookie", async () => {
    let blockedReviewId = "";
    for (let attempt = 0; attempt < 11; attempt++) {
      const { review } = submitReview({
        contentType: "prompt",
        contentId: "cookie-reset-report-" + attempt,
        userId: "rate-limit-author",
        rating: "up",
        content: "A distinct review for exercising anonymous report quotas.",
      });
      const response = await POST(
        makeRequest("http://localhost/api/reviews/report-limit/report", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-vercel-forwarded-for": "203.0.113.50",
            "x-forwarded-for": "198.51.100." + attempt,
          },
          // Omitting cookies creates a fresh identity on every request.
          body: JSON.stringify({ reason: "spam" }),
        }),
        makeContext(review.id)
      );
      expect(response.status).toBe(attempt < 10 ? 200 : 429);
      expect(getReviewById(review.id)?.reported).toBe(attempt < 10);
      if (attempt === 10) {
        blockedReviewId = review.id;
        expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
      }
    }

    const otherClient = await POST(
      makeRequest("http://localhost/api/reviews/report-limit/report", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-vercel-forwarded-for": "203.0.113.51",
        },
        body: JSON.stringify({ reason: "spam" }),
      }),
      makeContext(blockedReviewId)
    );
    expect(otherClient.status).toBe(200);
    expect(getReviewById(blockedReviewId)?.reported).toBe(true);
  });

  it("keeps the signed user report quota across changing client IPs", async () => {
    const cookie = USER_ID_COOKIE_NAME + "=" + createUserIdCookieValue("quota-reporter");
    for (let attempt = 0; attempt < 11; attempt++) {
      const { review } = submitReview({
        contentType: "prompt",
        contentId: "user-report-quota-" + attempt,
        userId: "rate-limit-author",
        rating: "up",
        content: "A distinct review for exercising signed user report quotas.",
      });
      const response = await POST(
        makeRequest("http://localhost/api/reviews/user-report-limit/report", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            cookie,
            "x-vercel-forwarded-for": "192.0.2." + (attempt + 100),
          },
          body: JSON.stringify({ reason: "spam" }),
        }),
        makeContext(review.id)
      );
      expect(response.status).toBe(attempt < 10 ? 200 : 429);
      expect(getReviewById(review.id)?.reported).toBe(attempt < 10);
    }
  });

});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { DELETE, GET, POST } from "./route";
import { USER_ID_COOKIE_NAME, createUserIdCookieValue } from "@/lib/user-id";
import * as ratingStore from "@/lib/ratings/rating-store";
import * as rateLimit from "@/lib/rate-limit";
import * as moderation from "@/lib/moderation/moderation-http";

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

function getHeaderValue(
  headers: NextRequestInit["headers"],
  name: string
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const found = headers.find(
      ([key]) => key.toLowerCase() === name.toLowerCase()
    );
    return found ? found[1] : null;
  }
  const record = headers as Record<string, string>;
  return record[name] ?? record[name.toLowerCase()] ?? null;
}

function makeRequest(url: string, init?: NextRequestInit): NextRequest {
  const request = new NextRequest(url, init);
  const cookieHeader = getHeaderValue(init?.headers, "cookie");

  if (cookieHeader) {
    const parts = cookieHeader.split(";").map((part) => part.trim());
    for (const part of parts) {
      if (!part) continue;
      const splitAt = part.indexOf("=");
      if (splitAt <= 0) continue;
      request.cookies.set(part.slice(0, splitAt), part.slice(splitAt + 1));
    }
  }

  return request;
}

describe("ratings API route", () => {
  let clientNumber = 0;
  beforeEach(() => {
    // Keep the real quota implementation; isolate each visitor between cases.
    vi.spyOn(rateLimit, "getTrustedClientIp").mockReturnValue(`192.0.2.${++clientNumber}`);
    (globalThis as unknown as Record<string, unknown>)["__jfp_rating_store__"] = undefined;
  });

  afterEach(() => vi.restoreAllMocks());

  it("rejects rotated-cookie duplicates while keeping signed ownership and unrelated clients independent", async () => {
    const target = { contentType: "prompt", contentId: "protected-anonymous-vote" };
    const vote = (options: { cookie?: string; ip?: string; attempt?: number; value?: string } = {}) => POST(makeRequest(
      "http://localhost/api/ratings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json", "user-agent": "RatingAdmissionTest/1",
          "x-vercel-forwarded-for": options.ip ?? "198.51.100.48",
          "x-forwarded-for": "203.0.113." + (options.attempt ?? 0),
          ...(options.cookie ? { cookie: `${USER_ID_COOKIE_NAME}=${options.cookie}` } : {}),
        },
        body: JSON.stringify({ ...target, value: options.value ?? "up", clientFingerprint: `untrusted-${options.attempt}` }),
      }
    ));
    const first = await vote();
    expect(first.status).toBe(200);
    const ownerCookie = first.cookies.get(USER_ID_COOKIE_NAME)!.value;
    const original = await first.json();
    expect(original.rating).not.toHaveProperty("clientFingerprint");

    for (let attempt = 1; attempt <= 3; attempt++) {
      const duplicate = await vote({ attempt, value: "down" });
      expect(duplicate.status).toBe(409);
      expect(duplicate.headers.get("Cache-Control")).toContain("no-store");
      expect(duplicate.headers.get("Set-Cookie")).toBeNull();
      expect(await duplicate.json()).toMatchObject({ code: "already_voted" });
    }
    const withoutCookie = await GET(makeRequest("http://localhost/api/ratings?contentType=prompt&contentId=protected-anonymous-vote"));
    expect(await withoutCookie.json()).toMatchObject({ userRating: null, summary: { total: 1, upvotes: 1 } });

    const otherClient = await vote({ ip: "198.51.100.49" });
    expect(otherClient.status).toBe(200);
    expect((await otherClient.json()).summary.total).toBe(2);
    const changed = await vote({ cookie: ownerCookie, ip: "198.51.100.49", value: "down" });
    expect(changed.status).toBe(200);
    expect((await changed.json()).summary).toMatchObject({ upvotes: 1, downvotes: 1, total: 2 });
    expect((await vote({ attempt: 4 })).status).toBe(409);

    const removed = await DELETE(deletion(target, undefined, ownerCookie));
    expect(removed.status).toBe(200);
    expect((await removed.json()).summary.total).toBe(1);
    const fresh = await vote({ attempt: 5 });
    expect(fresh.status).toBe(200);
    expect((await fresh.json()).summary.total).toBe(2);
  });

  it("still exhausts the IP request budget when duplicate votes are rejected", async () => {
    for (let attempt = 0; attempt < 31; attempt++) {
      const response = await POST(makeRequest("http://localhost/api/ratings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json", "x-vercel-forwarded-for": "198.51.100.50",
          "user-agent": "RatingAdmissionQuota/1",
        },
        body: JSON.stringify({ contentType: "prompt", contentId: "duplicate-quota", value: "up" }),
      }));
      expect(response.status).toBe(attempt === 0 ? 200 : attempt < 30 ? 409 : 429);
      if (attempt === 30) expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
  });

  it("returns validation errors for missing contentType/contentId", async () => {
    const request = makeRequest("http://localhost/api/ratings?contentId=missing-type");
    const response = await GET(request);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("contentType and contentId are required.");
  });

  it("rejects invalid content type", async () => {
    const request = makeRequest("http://localhost/api/ratings?contentType=invalid&contentId=abc");
    const response = await GET(request);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("Invalid content type.");
  });

  it("returns empty summary with public cache headers", async () => {
    const request = makeRequest("http://localhost/api/ratings?contentType=prompt&contentId=prompt-1");
    const response = await GET(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.summary.total).toBe(0);
    expect(payload.userRating).toBeNull();
    expect(response.headers.get("Cache-Control")).toContain("public");
  });

  it("returns private cache headers when userId is provided", async () => {
    const cookieValue = createUserIdCookieValue("user-1");
    const request = makeRequest(
      "http://localhost/api/ratings?contentType=prompt&contentId=prompt-2",
      {
        headers: {
          cookie: `${USER_ID_COOKIE_NAME}=${cookieValue}`,
        },
      }
    );
    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("private");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
  });

  it("rejects invalid JSON bodies", async () => {
    const request = makeRequest("http://localhost/api/ratings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("Invalid JSON body.");
  });

  it.each([null, [], "not an object", 42, true])("rejects non-object JSON body %j without creating a vote", async (body) => {
    const submit = vi.spyOn(ratingStore, "submitRating");
    const request = makeRequest("http://localhost/api/ratings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body." });
    expect(submit).not.toHaveBeenCalled();
  });

  it("returns an uncached retryable error when the summary backend fails", async () => {
    vi.spyOn(ratingStore, "getRatingSummary").mockRejectedValue(new ratingStore.RatingStoreUnavailableError());
    const response = await GET(makeRequest("http://localhost/api/ratings?contentType=prompt&contentId=idea-wizard"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
    const body = await response.json();
    expect(body.error).toContain("temporarily unavailable");
    expect(body.summary).toBeUndefined();
  });

  it("does not disguise a failed per-user read as an unrated visitor", async () => {
    vi.spyOn(ratingStore, "getUserRating").mockRejectedValue(new ratingStore.RatingStoreUnavailableError());
    const response = await GET(makeRequest("http://localhost/api/ratings?contentType=prompt&contentId=idea-wizard", {
      headers: { cookie: `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("reader")}` },
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await response.json()).userRating).toBeUndefined();
  });

  it("does not acknowledge or issue an identity cookie for an unpersisted vote", async () => {
    vi.spyOn(ratingStore, "submitRating").mockRejectedValue(new ratingStore.RatingStoreUnavailableError());
    const response = await POST(makeRequest("http://localhost/api/ratings", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contentType: "prompt", contentId: "idea-wizard", value: "up" }),
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect((await response.json()).success).toBeUndefined();
  });

  it.each(["prompt", "community-prompt"])("persists %s votes and reads back the user rating", async (contentType) => {
    const contentId = "prompt-3";
    const submitRequest = makeRequest("http://localhost/api/ratings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("user-3")}`,
      },
      body: JSON.stringify({
        contentType,
        contentId,
        value: "up",
      }),
    });

    const submitResponse = await POST(submitRequest);
    const submitPayload = await submitResponse.json();

    expect(submitResponse.status).toBe(200);
    expect(submitResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(submitPayload.success).toBe(true);
    expect(submitPayload.summary.total).toBe(1);

    const getRequest = makeRequest(
      `http://localhost/api/ratings?contentType=${contentType}&contentId=${contentId}`,
      {
        headers: {
          cookie: `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("user-3")}`,
        },
      }
    );
    const getResponse = await GET(getRequest);
    const getPayload = await getResponse.json();

    expect(getPayload.summary.total).toBe(1);
    expect(getPayload.userRating).toBe("up");
  });

  function deletion(body: unknown, userId?: string, cookieValue?: string) {
    return makeRequest("http://localhost/api/ratings", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        ...(userId || cookieValue ? {
          cookie: `${USER_ID_COOKIE_NAME}=${cookieValue ?? createUserIdCookieValue(userId!)}`,
        } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it("removes the signed visitor's vote and returns the persisted summary", async () => {
    const target = { contentType: "prompt" as const, contentId: "removable-prompt" };
    await ratingStore.submitRating({ ...target, userId: "voter", value: "up" });
    await ratingStore.submitRating({ ...target, userId: "other-voter", value: "down" });

    const response = await DELETE(deletion(target, "voter"));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(payload).toMatchObject({
      success: true, rating: null,
      summary: { ...target, upvotes: 0, downvotes: 1, total: 1, approvalRate: 0 },
    });
    expect(await ratingStore.getUserRating({ ...target, userId: "voter" })).toBeNull();
    expect(await ratingStore.getUserRating({ ...target, userId: "other-voter" })).toBe("down");

    const refreshed = await GET(makeRequest(
      "http://localhost/api/ratings?contentType=prompt&contentId=removable-prompt",
      { headers: { cookie: `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("voter")}` } },
    ));
    expect(await refreshed.json()).toEqual({ summary: payload.summary, userRating: null });
  });

  it("can remove the final vote repeatedly without negative or stale counts", async () => {
    const target = { contentType: "prompt" as const, contentId: "last-vote" };
    await ratingStore.submitRating({ ...target, userId: "voter", value: "down" });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await DELETE(deletion(target, "voter"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        success: true, rating: null,
        summary: { ...target, upvotes: 0, downvotes: 0, total: 0, approvalRate: 0, lastUpdated: null },
      });
    }
  });

  it.each([undefined, "victim", "victim.invalid"])(
    "requires signed ownership and never creates a removal identity (%s)",
    async (cookieValue) => {
      const target = { contentType: "prompt" as const, contentId: "protected-vote" };
      await ratingStore.submitRating({ ...target, userId: "victim", value: "up" });
      const remove = vi.spyOn(ratingStore, "removeRating");
      const response = await DELETE(deletion({ ...target, userId: "victim" }, undefined, cookieValue));
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(remove).not.toHaveBeenCalled();
      expect(await ratingStore.getUserRating({ ...target, userId: "victim" })).toBe("up");
    },
  );

  it("ignores body ownership and removes only the caller's own vote", async () => {
    const target = { contentType: "prompt" as const, contentId: "two-voters" };
    await ratingStore.submitRating({ ...target, userId: "caller", value: "down" });
    await ratingStore.submitRating({ ...target, userId: "victim", value: "up" });
    const response = await DELETE(deletion({ ...target, userId: "victim" }, "caller"));
    expect(response.status).toBe(200);
    expect(await ratingStore.getUserRating({ ...target, userId: "caller" })).toBeNull();
    expect(await ratingStore.getUserRating({ ...target, userId: "victim" })).toBe("up");
    expect((await response.json()).summary).toMatchObject({ upvotes: 1, downvotes: 0, total: 1 });
  });

  it("allows restricted visitors to withdraw their own vote", async () => {
    const target = { contentType: "prompt" as const, contentId: "restricted-voter" };
    await ratingStore.submitRating({ ...target, userId: "voter", value: "up" });
    const writeAccess = vi.spyOn(moderation, "checkCommunityWriteAccess")
      .mockResolvedValue(NextResponse.json({ error: "Restricted" }, { status: 403 }));
    const response = await DELETE(deletion(target, "voter"));
    expect(response.status).toBe(200);
    expect(writeAccess).not.toHaveBeenCalled();
    expect(await ratingStore.getUserRating({ ...target, userId: "voter" })).toBeNull();
  });

  it.each([null, [], "invalid", 42, {}, { contentType: "invalid", contentId: "id" },
    { contentType: "prompt", contentId: "x".repeat(201) }])(
    "rejects malformed removal payload %j without changing any vote",
    async (body) => {
      const remove = vi.spyOn(ratingStore, "removeRating");
      const response = await DELETE(deletion(body, "voter"));
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(remove).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid JSON in a removal request", async () => {
    const response = await DELETE(makeRequest("http://localhost/api/ratings", {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{",
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body." });
  });

  it("does not acknowledge removal when persistence fails", async () => {
    vi.spyOn(ratingStore, "removeRating").mockRejectedValue(new ratingStore.RatingStoreUnavailableError());
    const response = await DELETE(deletion({ contentType: "prompt", contentId: "idea-wizard" }, "voter"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect((await response.json()).success).toBeUndefined();
  });

  it("shares the mutation quota between setting and removing ratings", async () => {
    const target = { contentType: "prompt" as const, contentId: "quota-prompt" };
    for (let attempt = 0; attempt < 30; attempt++) {
      expect((await DELETE(deletion(target, "voter"))).status).toBe(200);
    }
    const response = await POST(makeRequest("http://localhost/api/ratings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: `${USER_ID_COOKIE_NAME}=${createUserIdCookieValue("voter")}`,
      },
      body: JSON.stringify({ ...target, value: "up" }),
    }));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await ratingStore.getUserRating({ ...target, userId: "voter" })).toBeNull();
  });
});

// @vitest-environment node
/**
 * Tests for /api/roadmap/[id]/vote (POST, DELETE)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

let POST: typeof import("./route").POST;
let DELETE: typeof import("./route").DELETE;
let getFeature: typeof import("@/lib/roadmap/roadmap-store").getFeature;

function clearStores() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g["__jfp_roadmap_store__"];
}

async function loadRoute() {
  ({ POST, DELETE } = await import("./route"));
  ({ getFeature } = await import("@/lib/roadmap/roadmap-store"));
}

function makeContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

function makeRequest(url: string, method: "POST" | "DELETE", headers?: HeadersInit) {
  return new NextRequest(url, {
    method,
    headers,
  });
}

describe("/api/roadmap/[id]/vote", () => {
  beforeEach(async () => {
    // Limiters are module instances, not global stores. Reimport the real route
    // so each test begins with a fresh quota without mocking its protection.
    vi.resetModules();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
    vi.stubEnv("JFP_USER_ID_SECRET", "roadmap-route-tests-secret-0123456789abcdef");
    clearStores();
    await loadRoute();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearStores();
  });

  describe("POST", () => {
    it("returns 404 for non-existent feature", async () => {
      const res = await POST(
        makeRequest("http://localhost/api/roadmap/nonexistent/vote", "POST"),
        makeContext("nonexistent")
      );
      expect(res.status).toBe(404);
    });

    it("rejects a duplicate vote from the same client after the cookie is reset", async () => {
      const headers = {
        "x-forwarded-for": "203.0.113.10",
        "user-agent": "RoadmapVoteTest/1.0",
      };

      const first = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", headers),
        makeContext("feat-002")
      );
      expect(first.status).toBe(200);

      const second = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", headers),
        makeContext("feat-002")
      );
      const payload = await second.json();

      expect(second.status).toBe(400);
      expect(payload.message).toBe("Already voted");
    });

    it("still allows a second vote from a different client fingerprint", async () => {
      const first = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", {
          "x-forwarded-for": "203.0.113.10",
          "user-agent": "RoadmapVoteTest/1.0",
        }),
        makeContext("feat-002")
      );
      const second = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", {
          "x-forwarded-for": "203.0.113.11",
          "user-agent": "RoadmapVoteTest/1.0",
        }),
        makeContext("feat-002")
      );

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
    });
  });

  describe("DELETE", () => {
    it("returns 404 for non-existent feature", async () => {
      const res = await DELETE(
        makeRequest("http://localhost/api/roadmap/nonexistent/vote", "DELETE"),
        makeContext("nonexistent")
      );
      expect(res.status).toBe(404);
    });

    it("does not let a different anonymous user unvote just because the fingerprint matches", async () => {
      const headers = {
        "x-forwarded-for": "203.0.113.12",
        "user-agent": "RoadmapVoteTest/1.0",
      };
      const initialVoteCount = getFeature("feat-002")?.voteCount ?? 0;

      const voteResponse = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", headers),
        makeContext("feat-002")
      );
      expect(voteResponse.status).toBe(200);
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount + 1);

      const unvoteResponse = await DELETE(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "DELETE", headers),
        makeContext("feat-002")
      );
      const payload = await unvoteResponse.json();

      expect(unvoteResponse.status).toBe(400);
      expect(payload.message).toBe("No vote to remove");
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount + 1);
    });

    it("keeps signed-cookie ownership when the voter changes networks and browser headers", async () => {
      const initialVoteCount = getFeature("feat-002")?.voteCount ?? 0;
      const voteResponse = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", {
          "x-vercel-forwarded-for": "203.0.113.20",
          "user-agent": "OriginalBrowser",
        }),
        makeContext("feat-002")
      );
      expect(voteResponse.status).toBe(200);
      const cookie = voteResponse.cookies.get("jfp_uid")?.value;
      expect(cookie).toBeTruthy();
      const { parseUserIdCookie, getUserIdFromRequest } = await import("@/lib/user-id");
      const owner = parseUserIdCookie(cookie);
      expect(owner).not.toBeNull();
      const { hasUserVoted } = await import("@/lib/roadmap/roadmap-store");
      expect(hasUserVoted("feat-002", owner!)).toBe(true);

      const unvoteRequest = makeRequest("http://localhost/api/roadmap/feat-002/vote", "DELETE", {
        "x-vercel-forwarded-for": "203.0.113.21",
        "user-agent": "ChangedBrowser",
        cookie: `jfp_uid=${cookie}`,
      });
      expect(getUserIdFromRequest(unvoteRequest)).toBe(owner);
      const unvoteResponse = await DELETE(unvoteRequest, makeContext("feat-002"));
      expect(unvoteResponse.status).toBe(200);
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount);
    });
  });

  describe("network request quota", () => {
    it("bounds cookie and User-Agent rotation using the trusted IP before issuing another identity", async () => {
      // This success-path fixture uses local stores. Every request supplies the
      // trusted Vercel header, which outranks spoofed headers in all modes.
      vi.stubEnv("NODE_ENV", "test");
      const initialVoteCount = getFeature("feat-002")?.voteCount ?? 0;
      const headers = (attempt: number, ip = "198.51.100.40") => ({
        "x-vercel-forwarded-for": ip,
        "x-forwarded-for": `203.0.113.${attempt}`,
        "x-real-ip": `192.0.2.${attempt}`,
        "user-agent": `RotatingBrowser/${attempt}`,
        cookie: `jfp_uid=reset-${attempt}`,
      });

      for (let attempt = 0; attempt < 20; attempt += 1) {
        const response = await POST(
          makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", headers(attempt)),
          makeContext("feat-002")
        );
        expect(response.status).toBe(200);
      }
      const blocked = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", headers(20)),
        makeContext("feat-002")
      );
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(blocked.headers.get("Cache-Control")).toContain("no-store");
      expect(blocked.headers.get("set-cookie")).toBeNull();
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount + 20);

      const otherNetwork = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", headers(21, "198.51.100.41")),
        makeContext("feat-002")
      );
      expect(otherNetwork.status).toBe(200);
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount + 21);
    });

    it("shares a budget across POST and DELETE and permits the owner again after expiry", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
      const initialVoteCount = getFeature("feat-002")?.voteCount ?? 0;
      const baseHeaders = {
        "x-vercel-forwarded-for": "198.51.100.50",
        "user-agent": "OriginalBrowser",
      };
      const voteResponse = await POST(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", "POST", baseHeaders),
        makeContext("feat-002")
      );
      expect(voteResponse.status).toBe(200);
      const cookie = voteResponse.cookies.get("jfp_uid")?.value;
      expect(cookie).toBeTruthy();

      for (let attempt = 0; attempt < 19; attempt += 1) {
        const response = await DELETE(
          makeRequest("http://localhost/api/roadmap/feat-002/vote", "DELETE", {
            ...baseHeaders,
            "user-agent": `DifferentBrowser/${attempt}`,
            cookie: `jfp_uid=reset-${attempt}`,
          }),
          makeContext("feat-002")
        );
        expect(response.status).toBe(400);
      }
      const ownerRequest = () => makeRequest("http://localhost/api/roadmap/feat-002/vote", "DELETE", {
        ...baseHeaders,
        cookie: `jfp_uid=${cookie}`,
      });
      const blocked = await DELETE(ownerRequest(), makeContext("feat-002"));
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("set-cookie")).toBeNull();
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount + 1);

      vi.setSystemTime(new Date("2026-11-30T12:01:01Z"));
      const allowed = await DELETE(ownerRequest(), makeContext("feat-002"));
      expect(allowed.status).toBe(200);
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount);
    });

    it.each(["POST", "DELETE"] as const)("returns 503 before identity creation when the %s quota backend fails", async (method) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example.test");
      vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-rate-limit-token");
      vi.stubEnv("JFP_USER_ID_SECRET", undefined);
      vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
      const fetchBackend = vi.fn(async () => new Response(null, { status: 503 }));
      vi.stubGlobal("fetch", fetchBackend);
      vi.resetModules();
      await loadRoute();
      const initialVoteCount = getFeature("feat-002")?.voteCount;

      const response = await (method === "POST" ? POST : DELETE)(
        makeRequest("http://localhost/api/roadmap/feat-002/vote", method, {
          "x-vercel-forwarded-for": "198.51.100.60",
          "user-agent": "AnonymousBrowser",
        }),
        makeContext("feat-002")
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "Voting is temporarily unavailable. Please try again later.",
      });
      expect(response.headers.get("Retry-After")).toBe("5");
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(getFeature("feat-002")?.voteCount).toBe(initialVoteCount);
      expect(fetchBackend).toHaveBeenCalledTimes(1);
    });
  });
});

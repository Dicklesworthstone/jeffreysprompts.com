/**
 * Tests for /api/dmca (POST, GET, PUT)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST, GET, PUT } from "./route";
import { createDmcaRepository } from "@/lib/legal/dmca-repository";

const TOKEN = "test-admin-token";
const { checkRateLimit } = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));

vi.mock("@/lib/rate-limit", () => ({
  createRateLimiter: () => ({
    check: checkRateLimit,
  }),
  getTrustedClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

function clearStore() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g["__jfp_dmca_store__"];
  delete g["__jfp_dmca_repository__"];
}

function authedRequest(url: string, init?: RequestInit): NextRequest {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${TOKEN}`);
  return new NextRequest(url, { ...init, headers, signal: (init as unknown as Record<string, unknown>)?.signal || undefined } as unknown as Record<string, unknown>);
}

const validDmcaPayload = {
  claimantName: "Test Claimant",
  claimantEmail: "claimant@example.com",
  claimantAddress: "123 Test St",
  copyrightedWorkDescription: "My original work that was copied",
  infringingContentUrl: "https://example.com/infringing",
  signature: "Test Claimant",
  goodFaithStatement: true,
  accuracyStatement: true,
  ownershipStatement: true,
};

describe("/api/dmca", () => {
  beforeEach(() => {
    vi.stubEnv("JFP_ADMIN_TOKEN", TOKEN);
    vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
    checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 10, retryAfterSeconds: 0 });
    clearStore();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("POST (DMCA request)", () => {
    it("returns 400 for missing required fields", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify({ claimantName: "Test" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("returns 400 for invalid email", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify({ ...validDmcaPayload, claimantEmail: "not-an-email" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("returns 400 when legal attestations not accepted", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify({ ...validDmcaPayload, goodFaithStatement: false }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("returns 400 for overly long description", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify({
            ...validDmcaPayload,
            copyrightedWorkDescription: "x".repeat(2001),
          }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("creates DMCA request with valid payload", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify(validDmcaPayload),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.requestId).toBeDefined();
      expect(data.status).toBeDefined();
    });

    it("returns 400 for invalid JSON", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: "not json",
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });
  });

  describe("POST (counter-notice)", () => {
    it("returns 400 for missing counter-notice fields", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify({ type: "counter", requestId: "test" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("returns 404 for non-existent request", async () => {
      const res = await POST(
        new NextRequest("http://localhost/api/dmca", {
          method: "POST",
          body: JSON.stringify({
            type: "counter",
            requestId: "nonexistent",
            name: "Counter Claimant",
            email: "counter@example.com",
            address: "456 Test Ave",
            statement: "This is my original work",
            signature: "Counter Claimant",
          }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(404);
    });
  });

  describe("GET (admin)", () => {
    it("returns 401 without admin token", async () => {
      const res = await GET(new NextRequest("http://localhost/api/dmca"));
      expect(res.status).toBe(401);
    });

    it("returns DMCA requests list", async () => {
      const res = await GET(authedRequest("http://localhost/api/dmca"));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.requests).toBeDefined();
      expect(data.stats).toBeDefined();
      expect(data.pagination).toBeDefined();
    });
  });

  describe("PUT (admin status update)", () => {
    it("returns 401 without admin token", async () => {
      const res = await PUT(
        new NextRequest("http://localhost/api/dmca", {
          method: "PUT",
          body: JSON.stringify({ requestId: "r1", status: "resolved" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(401);
    });

    it("returns 400 for missing fields", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/dmca", {
          method: "PUT",
          body: JSON.stringify({}),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("returns 400 for invalid status", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/dmca", {
          method: "PUT",
          body: JSON.stringify({ requestId: "nonexistent", status: "invalid_status" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("returns 404 for non-existent request", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/dmca", {
          method: "PUT",
          body: JSON.stringify({ requestId: "nonexistent", status: "removed", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(404);
    });
  });

  function jsonRequest(payload: unknown, method = "POST", authenticated = false) {
    const init = { method, body: JSON.stringify(payload), headers: { "content-type": "application/json" } };
    return authenticated ? authedRequest("http://localhost/api/dmca", init) : new NextRequest("http://localhost/api/dmca", init);
  }
  async function seedRequest() {
    const response = await POST(jsonRequest(validDmcaPayload));
    expect(response.status).toBe(200);
    const saved = await response.json();
    const record = await createDmcaRepository().get(saved.requestId);
    expect(record).not.toBeNull();
    return record!;
  }
  function counterPayload(requestId: string) {
    return { type: "counter", requestId, name: "Counter Claimant", email: "counter@example.com",
      address: "456 Test Ave", statement: "This is my original work", signature: "Counter Claimant" };
  }

  it.each([null, [], "body", 42])("rejects non-object JSON in both mutation routes: %j", async payload => {
    expect((await POST(jsonRequest(payload))).status).toBe(400);
    expect((await PUT(jsonRequest(payload, "PUT", true))).status).toBe(400);
  });

  it.each([
    { name: "x".repeat(141) }, { email: "x".repeat(250) + "@example.com" },
    { address: "x".repeat(301) }, { statement: "x".repeat(2001) },
    { signature: "x".repeat(141) }, { requestId: "x".repeat(201) }, { signatureDate: "invalid" },
  ])("rejects oversized or invalid counter evidence: %j", async fields => {
    const original = await seedRequest();
    const response = await POST(jsonRequest({ ...counterPayload(original.id), ...fields }));
    expect(response.status).toBe(400);
    expect(await createDmcaRepository().get(original.id)).toEqual(original);
  });

  it.each([
    { signatureDate: "not a date" }, { copyrightedWorkUrl: "javascript:alert(1)" },
    { claimantEmail: "x".repeat(250) + "@example.com" }, { type: "unknown" },
  ])("rejects invalid notice fields instead of silently dropping them: %j", async fields => {
    const response = await POST(jsonRequest({ ...validDmcaPayload, ...fields }));
    expect(response.status).toBe(400);
    expect((await createDmcaRepository().query()).pagination.total).toBe(0);
  });

  it("bounds streamed bodies even when the content-length header understates their size", async () => {
    const init = { method: "POST", body: JSON.stringify({ padding: "x".repeat(33000) }),
      headers: { "content-type": "application/json", "content-length": "1" } };
    const response = await POST(new NextRequest("http://localhost/api/dmca", init));
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect((await PUT(authedRequest("http://localhost/api/dmca", { ...init, method: "PUT" }))).status).toBe(413);
  });

  it("makes accepted counter evidence reviewable and refuses stale or repeated submissions", async () => {
    const original = await seedRequest();
    const accepted = await POST(jsonRequest(counterPayload(original.id)));
    expect(accepted.status).toBe(200);
    expect(Object.keys(await accepted.json()).sort()).toEqual(["requestId", "status", "success"]);
    const duplicate = await POST(jsonRequest({ ...counterPayload(original.id), statement: "Replace the first statement." }));
    expect(duplicate.status).toBe(409);
    const stale = await PUT(jsonRequest({ requestId: original.id, expectedUpdatedAt: original.updatedAt,
      status: "removed", reviewNotes: "Older review." }, "PUT", true));
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe("conflict");
    const queue = await GET(authedRequest("http://localhost/api/dmca?status=counter_pending"));
    const data = await queue.json();
    expect(data.canModerate).toBe(true);
    expect(data.pagination.total).toBe(1);
    expect(data.requests[0].counterNoticeContent).toBe(counterPayload(original.id).statement);
    const reviewed = await PUT(jsonRequest({ requestId: original.id, expectedUpdatedAt: data.requests[0].updatedAt,
      status: "dismissed", reviewNotes: "Reviewed the counter evidence." }, "PUT", true));
    expect(reviewed.status).toBe(200);
    const result = await reviewed.json();
    expect(result.request).toMatchObject({ status: "dismissed", resolvedBy: "super_admin",
      reviewNotes: "Reviewed the counter evidence.", counterNoticeContent: counterPayload(original.id).statement });
    expect((await POST(jsonRequest(counterPayload(original.id)))).status).toBe(409);
  });

  it("requires the review lease and bounds review notes before changing a notice", async () => {
    const original = await seedRequest();
    expect((await PUT(jsonRequest({ requestId: original.id, status: "removed" }, "PUT", true))).status).toBe(400);
    expect((await PUT(jsonRequest({ requestId: original.id, status: "removed", expectedUpdatedAt: original.updatedAt,
      reviewNotes: "x".repeat(2001) }, "PUT", true))).status).toBe(400);
    expect(await createDmcaRepository().get(original.id)).toEqual(original);
  });

  it("returns exact filtered pagination beyond 100 notices", async () => {
    const repository = createDmcaRepository();
    const original = await seedRequest();
    for (let index = 0; index < 104; index++) await repository.create({
      claimantName: original.claimantName, claimantEmail: original.claimantEmail, claimantAddress: original.claimantAddress,
      copyrightedWorkDescription: original.copyrightedWorkDescription, infringingContentUrl: original.infringingContentUrl,
      signature: original.signature, signatureDate: original.signatureDate,
    });
    const response = await GET(authedRequest("http://localhost/api/dmca?search=claimant&page=6&limit=20"));
    const result = await response.json();
    expect(result.pagination).toEqual({ page: 6, limit: 20, total: 105, totalPages: 6 });
    expect(result.requests).toHaveLength(5);
    expect(result.stats.pending).toBe(105);
  });

  it("allows support staff to read notices while declaring and enforcing their view-only access", async () => {
    const original = await seedRequest();
    vi.stubEnv("JFP_ADMIN_ROLE", "support");
    const queue = await GET(authedRequest("http://localhost/api/dmca"));
    expect(queue.status).toBe(200);
    expect((await queue.json()).canModerate).toBe(false);
    expect((await PUT(jsonRequest({ requestId: original.id, status: "removed", expectedUpdatedAt: original.updatedAt }, "PUT", true))).status).toBe(403);
    expect(await createDmcaRepository().get(original.id)).toEqual(original);
  });

  it("returns 503 for missing production storage on every permitted path", async () => {
    const original = await seedRequest();
    vi.stubEnv("NODE_ENV", "production");
    const responses = await Promise.all([
      POST(jsonRequest(validDmcaPayload)), POST(jsonRequest(counterPayload(original.id))),
      GET(authedRequest("http://localhost/api/dmca")),
      PUT(jsonRequest({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" }, "PUT", true)),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(response.headers.get("cache-control")).toContain("private, no-store");
      expect((await response.json()).code).toBe("storage_unavailable");
    }
  });

  it("fails closed on configured Redis outages without reporting success or leaking submitted evidence", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://dmca-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unavailable")));
    const response = await POST(jsonRequest(validDmcaPayload));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(validDmcaPayload.claimantEmail);
    expect((await createDmcaRepository({}).query()).pagination.total).toBe(0);
  });

  it("distinguishes unavailable persistent rate limits from an exhausted quota", async () => {
    checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfterSeconds: 5, backendUnavailable: true });
    expect((await POST(jsonRequest(validDmcaPayload))).status).toBe(503);
    checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfterSeconds: 60 });
    const response = await POST(jsonRequest(validDmcaPayload));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
  });
});

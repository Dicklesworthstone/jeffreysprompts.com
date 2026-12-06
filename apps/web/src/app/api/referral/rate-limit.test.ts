/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const CLIENT_IP = "198.51.100.40";

function request(
  path: "code" | "apply" | "stats",
  method: "GET" | "POST",
  { ip = CLIENT_IP, attempt = 0, body }: { ip?: string; attempt?: number; body?: string } = {}
) {
  return new NextRequest(`http://localhost/api/referral/${path}`, {
    method,
    headers: {
      "x-vercel-forwarded-for": ip,
      // Neither an arbitrary forwarding header nor a new browser identity
      // should create a fresh quota for the same platform-reported IP.
      "x-forwarded-for": `203.0.113.${attempt}`,
      "user-agent": `quota-test-${attempt}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
}

function clearReferralStore() {
  const globals = globalThis as typeof globalThis & { __jfp_referral_store__?: unknown };
  delete globals.__jfp_referral_store__;
}

beforeEach(() => {
  vi.resetModules();
  // Successful writes use real local test stores; trusted Vercel IP
  // precedence is the same as production for these requests.
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_USER_ID_SECRET", "referral-quota-regression-private-test-key");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  clearReferralStore();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  clearReferralStore();
});

describe("referral quotas independent of anonymous cookies", () => {
  it("shares code issuance limits across GET and POST despite cookie and user-agent resets", async () => {
    const route = await import("./code/route");
    const issuedCodes = new Set<string>();

    for (let attempt = 0; attempt < 20; attempt++) {
      const method = attempt % 2 === 0 ? "GET" : "POST";
      const response = await route[method](request("code", method, { attempt }));
      expect(response.status).toBe(200);
      issuedCodes.add((await response.json()).data.code);
      expect(response.headers.get("set-cookie")).toContain("jfp_uid=");
    }
    expect(issuedCodes.size).toBe(20);

    for (const method of ["GET", "POST"] as const) {
      const response = await route[method](request("code", method, { attempt: 99 }));
      expect(response.status).toBe(429);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect((await response.json()).success).toBe(false);
    }

    const otherClient = await route.GET(request("code", "GET", { ip: "198.51.100.41" }));
    expect(otherClient.status).toBe(200);
  });

  it("limits referral applications before a new identity or pending referral is created", async () => {
    const store = await import("@/lib/referral/referral-store");
    const { POST } = await import("./apply/route");
    const code = store.getOrCreateReferralCode("quota-referrer").code;
    const body = JSON.stringify({ code });

    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await POST(request("apply", "POST", { body, attempt }));
      expect(response.status).toBe(200);
      expect((await response.json()).data.applied).toBe(true);
    }
    expect(store.getReferralStats("quota-referrer").totalReferrals).toBe(10);

    const denied = await POST(request("apply", "POST", { body, attempt: 99 }));
    expect(denied.status).toBe(429);
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(denied.headers.get("set-cookie")).toBeNull();
    expect(store.getReferralStats("quota-referrer").totalReferrals).toBe(10);

    const otherClient = await POST(request("apply", "POST", { body, ip: "198.51.100.41" }));
    expect(otherClient.status).toBe(200);
    expect(store.getReferralStats("quota-referrer").totalReferrals).toBe(11);
  });

  it("shares the issuance budget with stateless codes returned by referral statistics", async () => {
    const codes = await import("./code/route");
    const stats = await import("./stats/route");
    const issuedCodes = new Set<string>();

    for (let attempt = 0; attempt < 20; attempt++) {
      const fromStats = attempt % 2 === 0;
      const response = fromStats
        ? await stats.GET(request("stats", "GET", { attempt }))
        : await codes.GET(request("code", "GET", { attempt }));
      expect(response.status).toBe(200);
      const payload = await response.json();
      issuedCodes.add(fromStats ? payload.data.code.code : payload.data.code);
    }
    expect(issuedCodes.size).toBe(20);

    const deniedResponses = await Promise.all([
      stats.GET(request("stats", "GET", { attempt: 99 })),
      codes.GET(request("code", "GET", { attempt: 100 })),
      codes.POST(request("code", "POST", { attempt: 101 })),
    ]);
    for (const response of deniedResponses) {
      expect(response.status).toBe(429);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    }

    const otherClient = await stats.GET(request("stats", "GET", { ip: "198.51.100.41" }));
    expect(otherClient.status).toBe(200);
  });

  it("counts malformed application attempts before parsing the body", async () => {
    const { POST } = await import("./apply/route");
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await POST(request("apply", "POST", { attempt, body: "{" }));
      expect(response.status).toBe(400);
      expect(response.headers.get("set-cookie")).toBeNull();
    }

    const response = await POST(request("apply", "POST", { body: JSON.stringify({ code: "unknown" }) }));
    expect(response.status).toBe(429);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it.each([null, [], false, 42, "not an object", {}])("rejects a non-object or missing-code payload without issuing an identity: %j", async (payload) => {
    const { POST } = await import("./apply/route");
    const response = await POST(request("apply", "POST", { body: JSON.stringify(payload) }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Referral code is required.");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it.each(["GET", "POST"] as const)("fails closed when the configured code-quota backend is unavailable (%s)", async (method) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://quota.example.test");
    // An incomplete backend configuration must not reset to a fresh local quota.
    const route = await import("./code/route");
    const response = await route[method](request("code", method));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await response.json()).success).toBe(false);
  });

  it("does not create a referral when its configured quota backend is unavailable", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://quota.example.test");
    const store = await import("@/lib/referral/referral-store");
    const code = store.getOrCreateReferralCode("quota-referrer").code;
    const { POST } = await import("./apply/route");
    const response = await POST(request("apply", "POST", { body: JSON.stringify({ code }) }));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(store.getReferralStats("quota-referrer").totalReferrals).toBe(0);
  });

  it("does not issue a stateless code through statistics when its configured quota backend is unavailable", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://quota.example.test");
    const { GET } = await import("./stats/route");
    const response = await GET(request("stats", "GET"));
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

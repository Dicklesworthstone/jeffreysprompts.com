/** Tests for public report intake, validation, receipts and unavailable storage. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { createReportRepository } from "@/lib/reporting/report-repository";

let testNumber = 0;
let testIp = "";
const valid = { contentType: "prompt", contentId: "idea-wizard", reason: "spam", details: "Misleading content" };
function makeReport(body: unknown, ip = testIp): NextRequest {
  return new NextRequest("http://localhost/api/reports", {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-vercel-forwarded-for": ip },
  });
}

describe("POST /api/reports", () => {
  beforeEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).__jfp_content_report_store__;
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
    // The module-level limiter intentionally retains quota across requests.
    testIp = "10.1." + Math.floor(++testNumber / 250) + "." + (testNumber % 250);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it.each([
    { contentType: "prompt" },
    { ...valid, contentType: "invalid" },
    { ...valid, reason: "invalid_reason" },
    { ...valid, contentId: "" },
    { ...valid, contentId: { unsafe: true } },
    { ...valid, details: "x".repeat(501) },
    { ...valid, details: ["not text"] },
    { ...valid, contentTitle: "x".repeat(141) },
  ])("rejects malformed report fields before storing anything: %j", async body => {
    const response = await POST(makeReport(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_report", message: expect.any(String) });
    expect((await createReportRepository().query()).pagination.total).toBe(0);
  });

  it("returns a receipt only after storing the report with the trusted reporter identity", async () => {
    const response = await POST(makeReport({ ...valid, reporter: { id: "forged-reporter" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json();
    expect(data).toMatchObject({ success: true, reportId: expect.any(String), content: { type: "prompt", id: valid.contentId } });
    expect(await createReportRepository().get(data.reportId)).toMatchObject({
      status: "pending", details: valid.details, reporter: { id: testIp, ip: testIp },
    });
  });

  it("returns the original receipt for a duplicate instead of storing another report", async () => {
    const first = await POST(makeReport(valid));
    const original = await first.json();
    const second = await POST(makeReport(valid));
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      error: "duplicate_report", reportId: original.reportId, message: expect.stringContaining("already received"),
    });
    expect((await createReportRepository().query()).pagination.total).toBe(1);
  });

  it("deduplicates simultaneous requests and returns the same receipt", async () => {
    const responses = await Promise.all([POST(makeReport(valid)), POST(makeReport(valid))]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(bodies[0].reportId).toBe(bodies[1].reportId);
  });

  it("accepts independent reporters and keeps the established daily request limit", async () => {
    for (let index = 0; index < 10; index++) {
      const response = await POST(makeReport({ ...valid, contentId: "item-" + index }));
      expect(response.status).toBe(200);
    }
    const limited = await POST(makeReport({ ...valid, contentId: "over-limit" }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    const independent = await POST(makeReport(valid, testIp + "-other"));
    expect(independent.status).toBe(200);
    expect((await createReportRepository().query()).pagination.total).toBe(11);
  });

  it("returns retryable 503 without a success receipt when production persistence is missing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = await POST(makeReport(valid));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "report_store_unavailable", message: expect.any(String),
    });
  });

  it("returns 503 for failed configured storage without falling back to the local queue", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://reports-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Connection unavailable")));
    const response = await POST(makeReport(valid));
    expect(response.status).toBe(503);
    expect((await createReportRepository({}).query()).pagination.total).toBe(0);
  });

  it("rejects invalid JSON with no stored report", async () => {
    const response = await POST(new NextRequest("http://localhost/api/reports", {
      method: "POST", body: "not json", headers: { "content-type": "application/json" },
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });
});

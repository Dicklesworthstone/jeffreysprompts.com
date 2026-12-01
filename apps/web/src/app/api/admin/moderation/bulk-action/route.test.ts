/** Tests for versioned bulk report decisions and partial conflict results. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { createReportRepository } from "@/lib/reporting/report-repository";

const TOKEN = "test-admin-token";
const URL = "http://localhost/api/admin/moderation/bulk-action";
const item = { reportId: "missing", expectedVersion: crypto.randomUUID() };
function authedRequest(body: unknown): NextRequest {
  return new NextRequest(URL, {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" },
  });
}
const submission = {
  contentType: "prompt" as const, contentId: "idea-wizard", reason: "spam" as const,
  reporter: { id: "reporter" },
};

describe("POST /api/admin/moderation/bulk-action", () => {
  beforeEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).__jfp_content_report_store__;
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("JFP_ADMIN_TOKEN", TOKEN);
    vi.stubEnv("JFP_ADMIN_ROLE", "moderator");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("requires authorization before parsing a bulk decision", async () => {
    const response = await POST(new NextRequest(URL, { method: "POST", body: "not json" }));
    expect(response.status).toBe(401);
  });

  it("rejects review attempts from the support role", async () => {
    vi.stubEnv("JFP_ADMIN_ROLE", "support");
    const response = await POST(authedRequest({ items: [item], action: "dismiss" }));
    expect(response.status).toBe(403);
  });

  it.each([
    { items: [], action: "dismiss" },
    { action: "dismiss" },
    { items: [123, ""], action: "dismiss" },
    { items: [{ reportId: "missing" }], action: "dismiss" },
    { itemIds: ["missing"], action: "dismiss" },
    { items: [item] },
    { items: [item], action: "nuke" },
    { items: [item, item], action: "dismiss" },
    { items: [item], action: "dismiss", reason: "x".repeat(2001) },
  ])("rejects invalid, unversioned or duplicate selections: %j", async body => {
    const response = await POST(authedRequest(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_report_request" });
  });

  it("rejects batches above 100 reports", async () => {
    const items = Array.from({ length: 101 }, (_, index) => ({ reportId: "report-" + index, expectedVersion: crypto.randomUUID() }));
    expect((await POST(authedRequest({ items, action: "dismiss" }))).status).toBe(400);
  });

  it("returns per-item outcomes for pending, stale, processed and missing reports", async () => {
    const repository = createReportRepository();
    const pending = await repository.create(submission);
    const stale = await repository.create({ ...submission, contentId: "stale" });
    const already = await repository.create({ ...submission, contentId: "already-reviewed" });
    await repository.review({
      reportId: stale.id, expectedVersion: stale.version, action: "warn", reviewerId: "previous",
    });
    const reviewed = await repository.review({
      reportId: already.id, expectedVersion: already.version, action: "remove", reviewerId: "previous",
    });
    const response = await POST(authedRequest({
      items: [
        { reportId: pending.id, expectedVersion: pending.version },
        { reportId: stale.id, expectedVersion: stale.version },
        { reportId: already.id, expectedVersion: reviewed!.version },
        item,
      ],
      action: "dismiss", reason: "Reviewed the linked content", reviewerId: "forged-actor",
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json();
    expect(data.summary).toEqual({ total: 4, succeeded: 1, failed: 3 });
    expect(data.results).toMatchObject([
      { reportId: pending.id, success: true, action: "dismiss", version: expect.any(String) },
      { reportId: stale.id, success: false, error: "report_conflict" },
      { reportId: already.id, success: false, error: "report_already_processed" },
      { reportId: item.reportId, success: false, error: "report_not_found" },
    ]);
    expect(data.message).toBe("Recorded decisions for 1 of 4 reports.");
    expect(await repository.get(pending.id)).toMatchObject({
      version: data.results[0].version, status: "dismissed", reviewNotes: "Reviewed the linked content", reviewedBy: "moderator",
    });
    expect(await repository.get(stale.id)).toMatchObject({ action: "warn", reviewedBy: "previous" });
    expect(await repository.get(already.id)).toEqual(reviewed);
  });

  it("validates all selections before recording any decisions", async () => {
    const repository = createReportRepository();
    const report = await repository.create(submission);
    const response = await POST(authedRequest({
      items: [
        { reportId: report.id, expectedVersion: report.version },
        { reportId: "bad", expectedVersion: "not-a-version" },
      ], action: "dismiss",
    }));
    expect(response.status).toBe(400);
    expect(await repository.get(report.id)).toEqual(report);
  });

  it("handles missing reports without claiming that any decision succeeded", async () => {
    const response = await POST(authedRequest({ items: [item], action: "dismiss" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      summary: { total: 1, succeeded: 0, failed: 1 },
      results: [{ reportId: item.reportId, success: false, error: "report_not_found" }],
    });
  });

  it("returns retryable 503 without recording volatile production decisions", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = await POST(authedRequest({ items: [item], action: "dismiss" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toMatchObject({ error: "report_store_unavailable" });
  });

  it("handles malformed JSON", async () => {
    const response = await POST(new NextRequest(URL, {
      method: "POST", body: "not json", headers: { authorization: "Bearer " + TOKEN },
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });
});

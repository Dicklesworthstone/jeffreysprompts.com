/** Tests for the versioned moderation queue and recorded decisions. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, PUT } from "./route";
import { createReportRepository } from "@/lib/reporting/report-repository";

const TOKEN = "test-admin-token";
const URL = "http://localhost/api/admin/reports";
function getRequest(query = "") {
  return new NextRequest(URL + query, { headers: { authorization: "Bearer " + TOKEN } });
}
function reviewRequest(body: unknown, extraHeaders: Record<string, string> = {}) {
  return new NextRequest(URL, {
    method: "PUT", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json", ...extraHeaders },
  });
}
const submission = {
  contentType: "prompt" as const, contentId: "idea-wizard", reason: "spam" as const,
  reporter: { id: "reporter" },
};

describe("/api/admin/reports", () => {
  beforeEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).__jfp_content_report_store__;
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("JFP_ADMIN_TOKEN", TOKEN);
    vi.stubEnv("JFP_ADMIN_ROLE", "moderator");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("requires authentication before reading or parsing decisions", async () => {
    expect((await GET(new NextRequest(URL))).status).toBe(401);
    const response = await PUT(new NextRequest(URL, { method: "PUT", body: "invalid json" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("allows support to view reports but prevents client headers from granting review permission", async () => {
    vi.stubEnv("JFP_ADMIN_ROLE", "support");
    expect((await GET(getRequest())).status).toBe(200);
    const response = await PUT(reviewRequest({
      reportId: "missing", expectedVersion: crypto.randomUUID(), action: "dismiss",
    }, { "x-jfp-admin-role": "super_admin" }));
    expect(response.status).toBe(403);
  });

  it("exposes full filtered pagination and stats rather than truncating the queue to one page", async () => {
    const repository = createReportRepository();
    for (let index = 0; index < 47; index++) {
      const report = await repository.create({ ...submission, contentId: "item-" + index });
      if (index === 0) await repository.review({
        reportId: report.id, expectedVersion: report.version, action: "dismiss", reviewerId: "admin",
      });
    }
    const response = await GET(getRequest("?page=3"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json();
    expect(data.reports).toHaveLength(6);
    expect(data.reports.every((report: { status: string; version: string }) =>
      report.status === "pending" && typeof report.version === "string")).toBe(true);
    expect(data.pagination).toEqual({ page: 3, limit: 20, total: 46, totalPages: 3 });
    expect(data.stats).toEqual({ pending: 46, reviewed: 0, actioned: 0, dismissed: 1 });
    const all = await (await GET(getRequest("?status=all&limit=200"))).json();
    expect(all.pagination).toEqual({ page: 1, limit: 50, total: 47, totalPages: 1 });
    expect(all.reports).toHaveLength(47);
  });

  it("rejects invalid queue filters rather than displaying a misleading empty queue", async () => {
    const response = await GET(getRequest("?status=made-up"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_report_request" });
  });

  it("records a decision and review notes with the server actor, and serves them on later reads", async () => {
    const repository = createReportRepository();
    const created = await repository.create(submission);
    const page = await (await GET(getRequest())).json();
    const loaded = page.reports[0];
    const response = await PUT(reviewRequest({
      reportId: loaded.id, expectedVersion: loaded.version, action: "remove",
      notes: "Confirmed duplicated instructions", reviewerId: "forged-actor",
    }));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toMatchObject({
      success: true, reportId: created.id, status: "actioned", action: "remove",
      notes: "Confirmed duplicated instructions", reviewedBy: "moderator", processedAt: expect.any(String),
      message: "Report decision recorded.",
    });
    expect(data.version).not.toBe(loaded.version);
    const reviewed = await (await GET(getRequest("?status=actioned"))).json();
    expect(reviewed.reports[0]).toMatchObject({
      id: created.id, version: data.version, action: "remove",
      reviewNotes: "Confirmed duplicated instructions", reviewedBy: "moderator",
    });
    expect((await (await GET(getRequest())).json()).pagination.total).toBe(0);
  });

  it("returns actionable conflicts without replacing an earlier decision", async () => {
    const repository = createReportRepository();
    const report = await repository.create(submission);
    const request = { reportId: report.id, expectedVersion: report.version };
    const first = await PUT(reviewRequest({ ...request, action: "dismiss", notes: "False positive" }));
    expect(first.status).toBe(200);
    const competing = await PUT(reviewRequest({ ...request, action: "warn", notes: "Stale decision" }));
    expect(competing.status).toBe(409);
    expect(await competing.json()).toMatchObject({
      error: "report_conflict", reportId: report.id, message: expect.stringContaining("Refresh"),
    });
    expect(await repository.get(report.id)).toMatchObject({
      action: "dismiss", reviewNotes: "False positive",
    });
  });

  it.each([
    { action: "dismiss", expectedVersion: crypto.randomUUID() },
    { reportId: "missing", expectedVersion: crypto.randomUUID() },
    { reportId: "missing", action: "dismiss" },
    { reportId: "missing", expectedVersion: "invalid", action: "dismiss" },
    { reportId: "missing", expectedVersion: crypto.randomUUID(), action: "nuke" },
    { reportId: "missing", expectedVersion: crypto.randomUUID(), action: "dismiss", notes: "x".repeat(2001) },
  ])("rejects incomplete or invalid decisions: %j", async body => {
    const response = await PUT(reviewRequest(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_report_request" });
  });

  it("returns 404 for a valid decision referencing an unknown report", async () => {
    const response = await PUT(reviewRequest({
      reportId: "missing", expectedVersion: crypto.randomUUID(), action: "dismiss",
    }));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "report_not_found" });
  });

  it("rejects malformed JSON", async () => {
    const response = await PUT(new NextRequest(URL, {
      method: "PUT", body: "{", headers: { authorization: "Bearer " + TOKEN },
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });

  it("returns retryable storage failures instead of empty production queues or successful decisions", async () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const response of [
      await GET(getRequest()),
      await PUT(reviewRequest({ reportId: "missing", expectedVersion: crypto.randomUUID(), action: "dismiss" })),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toMatchObject({ error: "report_store_unavailable" });
    }
  });
});

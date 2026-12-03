/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prompts, bundles, workflows } from "@jeffreysprompts/core/prompts";
import { adminDashboardSchema } from "@/lib/admin/dashboard";
import { createReportRepository } from "@/lib/reporting/report-repository";
import { createReviewRepository } from "@/lib/reviews/review-repository";
import { createSupportTicketRepository } from "@/lib/support/ticket-repository";
import { GET } from "./route";

const TOKEN = "dashboard-test-admin-token";
const NO_STORE = "private, no-store, max-age=0";
function request(token: string | null = TOKEN, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/admin/stats", {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
}
function clearStores() {
  const state = globalThis as unknown as Record<string, unknown>;
  for (const key of ["__jfp_content_report_store__", "__jfp_support_ticket_store__", "__jfp_review_store__"]) delete state[key];
}
async function snapshot() {
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe(NO_STORE);
  return adminDashboardSchema.parse(await response.json());
}

beforeEach(() => {
  clearStores();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_ADMIN_TOKEN", TOKEN);
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", "false");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
});
afterEach(() => {
  clearStores();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("admin operational snapshot", () => {
  it.each([null, "wrong-token"])("rejects %s before accessing private storage", async token => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://dashboard-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "private-storage-token");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await GET(request(token));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["support", "moderator"])("denies the %s role even with a forged role header", async role => {
    vi.stubEnv("JFP_ADMIN_ROLE", role);
    const response = await GET(request(TOKEN, { "x-jfp-admin-role": "super_admin" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("requires configured production administrator access", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("JFP_ADMIN_TOKEN", undefined);
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "admin_token_not_configured" });
  });

  it("returns the real catalog and zero counts only for successfully read empty queues", async () => {
    const data = await snapshot();
    expect(data.status).toBe("ok");
    expect(data.catalog).toEqual({ prompts: prompts.length, bundles: bundles.length, workflows: workflows.length });
    expect(data.queues.reports).toEqual({ status: "available", data: { counts: { pending: 0, reviewed: 0, actioned: 0, dismissed: 0 }, recent: [] } });
    expect(data.queues.reviews).toEqual({ status: "available", data: { pending: 0, oldest: [] } });
    expect(data.queues.support).toEqual({ status: "available", data: { counts: { open: 0, pending: 0, resolved: 0, closed: 0 }, recent: [] } });
    expect(data).not.toHaveProperty("totalUsers");
    expect(data).not.toHaveProperty("mrr");
  });

  it("reads complete queue counts with bounded ordered previews and excludes private record fields", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const reports = createReportRepository();
    const reviews = createReviewRepository();
    const support = createSupportTicketRepository();
    const accessTokens: string[] = [];
    for (let index = 0; index < 7; index++) {
      vi.setSystemTime(new Date(`2026-11-${String(index + 10).padStart(2, "0")}T12:00:00.000Z`));
      const report = await reports.create({
        contentType: "prompt", contentId: "idea-wizard", contentTitle: `Reported item ${index}`, reason: "spam",
        details: "private-report-details", reporter: { id: `private-reporter-${index}`, email: "private-reporter@example.test", ip: "203.0.113.1" },
      });
      if (index === 0) await reports.review({ reportId: report.id, expectedVersion: report.version, action: "dismiss", notes: "private-review-notes", reviewerId: "admin" });
      const { review } = await reviews.submitReview({
        contentType: "prompt", contentId: "idea-wizard", userId: `private-author-${index}`,
        displayName: "private-display-name", content: "private-review-body", rating: "up",
      });
      await reviews.reportReview({ reviewId: review.id, reporterId: "private-review-reporter", reason: "private-review-reason" });
      const ticket = await support.create({
        name: "private-customer-name", email: "private-customer@example.test", subject: `Support request ${index}`,
        message: "private-ticket-body", reviewNote: "private-support-note", category: "technical", priority: "high",
        status: index === 0 ? "resolved" : index === 1 ? "pending" : "open",
      });
      accessTokens.push(ticket.accessToken);
    }
    const data = await snapshot();
    expect(data.status).toBe("ok");
    expect(data.queues.reports.data?.counts).toEqual({ pending: 6, reviewed: 0, actioned: 0, dismissed: 1 });
    expect(data.queues.reports.data?.recent.map(report => report.title)).toEqual([6, 5, 4, 3, 2].map(index => `Reported item ${index}`));
    expect(data.queues.reviews.data?.pending).toBe(7);
    expect(data.queues.reviews.data?.oldest).toHaveLength(5);
    expect(data.queues.reviews.data?.oldest[0]).toMatchObject({ title: prompts.find(prompt => prompt.id === "idea-wizard")!.title, reportedAt: "2026-11-10T12:00:00.001Z" });
    expect(data.queues.support.data?.counts).toEqual({ open: 5, pending: 1, resolved: 1, closed: 0 });
    expect(data.queues.support.data?.recent.map(ticket => ticket.subject)).toEqual([6, 5, 4, 3, 2].map(index => `Support request ${index}`));
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("private-");
    expect(serialized).not.toContain("203.0.113.1");
    for (const token of accessTokens) expect(serialized).not.toContain(token);
  });

  it("refreshes counts after real moderation decisions and support updates", async () => {
    const reports = createReportRepository();
    const support = createSupportTicketRepository();
    const report = await reports.create({ contentType: "prompt", contentId: "idea-wizard", reason: "spam", reporter: { id: "reader" } });
    const ticket = await support.create({ name: "Developer", email: "developer@example.test", subject: "Export failed", message: "Please help with export.", category: "technical", priority: "normal" });
    expect((await snapshot()).queues.reports.data?.counts.pending).toBe(1);
    await reports.review({ reportId: report.id, expectedVersion: report.version, action: "warn", reviewerId: "admin" });
    await support.mutate({ ticketNumber: ticket.ticketNumber, expectedUpdatedAt: ticket.updatedAt, actor: "support", status: "resolved" });
    const data = await snapshot();
    expect(data.queues.reports.data?.counts).toMatchObject({ pending: 0, actioned: 1 });
    expect(data.queues.reports.data?.recent).toEqual([]);
    expect(data.queues.support.data?.counts).toMatchObject({ open: 0, resolved: 1 });
  });

  it("does not report transient development data as a shared production queue", async () => {
    await createReportRepository().create({ contentType: "prompt", contentId: "idea-wizard", reason: "spam", reporter: { id: "reader" } });
    vi.stubEnv("NODE_ENV", "production");
    const data = await snapshot();
    expect(data.status).toBe("degraded");
    expect(data.catalog.prompts).toBe(prompts.length);
    for (const source of Object.values(data.queues)) expect(source).toEqual({ status: "unavailable", data: null });
  });

  it("retains healthy shared queues when one storage operation fails, without leaking backend details", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://dashboard-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "private-storage-token");
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body));
      if (command[0] === "HGETALL") return Response.json({ result: [] });
      if (command[0] === "EVAL" && command[2] === 5) {
        return Response.json({ result: [0, JSON.stringify({ open: 0, pending: 0, resolved: 0, closed: 0 }), []] });
      }
      return new Response("private-backend-failure-detail", { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const data = await snapshot();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(data.status).toBe("degraded");
    expect(data.queues.reports.status).toBe("available");
    expect(data.queues.support.status).toBe("available");
    expect(data.queues.reviews).toEqual({ status: "unavailable", data: null });
    expect(JSON.stringify(data)).not.toContain("private-");
  });
});

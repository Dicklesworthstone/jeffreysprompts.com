import { NextRequest, NextResponse } from "next/server";
import { prompts, bundles, workflows } from "@jeffreysprompts/core/prompts";
import { checkAdminPermission } from "@/lib/admin/permissions";
import type { AdminDashboardData, DashboardSource } from "@/lib/admin/dashboard";
import { createReportRepository } from "@/lib/reporting/report-repository";
import { getReportReasonLabel } from "@/lib/reporting/report-store";
import { createReviewRepository } from "@/lib/reviews/review-repository";
import { createSupportTicketRepository } from "@/lib/support/ticket-repository";

const ADMIN_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", ADMIN_HEADERS["Cache-Control"]);
  return response;
}

function projectSource<T, U>(result: PromiseSettledResult<T>, project: (value: T) => U): DashboardSource<U> {
  if (result.status === "fulfilled") {
    try {
      return { status: "available", data: project(result.value) };
    } catch {
      // A malformed source is unavailable, not an empty queue.
    }
  }
  return { status: "unavailable", data: null };
}

const titles = new Map<string, string>([
  ...prompts.map(prompt => [`prompt:${prompt.id}`, prompt.title] as const),
  ...bundles.map(bundle => [`bundle:${bundle.id}`, bundle.title] as const),
  ...workflows.map(workflow => [`workflow:${workflow.id}`, workflow.title] as const),
]);

/** A bounded operational snapshot; failures never become invented zero counts. */
export async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "admins.view");
  if (!auth.ok) {
    const status = auth.reason === "unauthorized" ? 401 : 403;
    return adminJson(
      { error: auth.reason ?? "forbidden" },
      { status }
    );
  }

  const [reports, reviews, support] = await Promise.allSettled([
    (async () => createReportRepository().query({ status: "pending", limit: 5, sort: "recent" }))(),
    (async () => {
      // The review repository permits a local backend for existing callers.
      // A production dashboard must not represent that transient state as the
      // shared moderation queue when durable storage has not been configured.
      if (process.env.NODE_ENV === "production" &&
          process.env.UPSTASH_REDIS_REST_URL === undefined &&
          process.env.UPSTASH_REDIS_REST_TOKEN === undefined) {
        throw new Error("Shared reviews are unavailable");
      }
      return createReviewRepository().listReportedReviews({ limit: 5 });
    })(),
    (async () => createSupportTicketRepository().list({ limit: 5 }))(),
  ]);

  const queues: AdminDashboardData["queues"] = {
    reports: projectSource(reports, result => ({
      counts: result.stats,
      recent: result.reports.map(report => ({
        id: report.id,
        title: report.contentTitle || titles.get(`${report.contentType}:${report.contentId}`) || report.contentId,
        contentType: report.contentType,
        reason: getReportReasonLabel(report.reason),
        priority: report.priority.level,
        createdAt: report.createdAt,
      })),
    })),
    reviews: projectSource(reviews, result => ({
      pending: result.total,
      oldest: result.reviews.map(review => ({
        contentId: review.contentId,
        contentType: review.contentType,
        title: titles.get(`${review.contentType}:${review.contentId}`) || review.contentId,
        reportedAt: review.reportInfo.createdAt,
      })),
    })),
    support: projectSource(support, result => ({
      counts: result.stats,
      recent: result.tickets.map(ticket => ({
        ticketNumber: ticket.ticketNumber, subject: ticket.subject,
        status: ticket.status, priority: ticket.priority, updatedAt: ticket.updatedAt,
      })),
    })),
  };

  const data: AdminDashboardData = {
    status: Object.values(queues).every(source => source.status === "available") ? "ok" : "degraded",
    generatedAt: new Date().toISOString(),
    catalog: { prompts: prompts.length, bundles: bundles.length, workflows: workflows.length },
    queues,
  };

  return adminJson(data);
}

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { ZodError } from "zod";
import {
  createReportRepository, createReportSchema, ReportStoreUnavailableError,
  ReportDuplicateError, ReportCapacityError, REPORT_DUPLICATE_WINDOW_MS,
} from "@/lib/reporting/report-repository";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

const reportRateLimiter = createRateLimiter({
  name: "reports", windowMs: REPORT_DUPLICATE_WINDOW_MS, maxRequests: 10,
});

function json(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    const input = createReportSchema.parse(await request.json());
    const reporterId = getTrustedClientIp(request);
    const quota = await reportRateLimiter.check(reporterId);
    if (quota.backendUnavailable) throw new ReportStoreUnavailableError();
    if (!quota.allowed) {
      return json({ error: "rate_limited", message: "Report limit reached. Please try again later." }, {
        status: 429, headers: { "Retry-After": String(quota.retryAfterSeconds) },
      });
    }
    // Duplicate checking and creation commit together across every worker.
    const report = await createReportRepository().create({
      ...input, reporter: { id: reporterId, ip: reporterId },
    });
    return json({
      success: true, reportId: report.id,
      content: { type: report.contentType, id: report.contentId, title: report.contentTitle ?? null },
    });
  } catch (error) {
    if (error instanceof ZodError) return json({ error: "invalid_report", message: error.issues[0]?.message ?? "Invalid report." }, { status: 400 });
    if (error instanceof SyntaxError) return json({ error: "invalid_json", message: "Invalid JSON body." }, { status: 400 });
    if (error instanceof ReportDuplicateError) return json({ error: "duplicate_report", message: error.message, reportId: error.reportId }, { status: 409 });
    if (error instanceof ReportCapacityError) return json({ error: "report_capacity", message: error.message }, { status: 409 });
    if (error instanceof ReportStoreUnavailableError) return json({ error: "report_store_unavailable", message: error.message }, {
      status: 503, headers: { "Retry-After": "5" },
    });
    return json({ error: "internal_error", message: "Unable to submit the report." }, { status: 500 });
  }
}

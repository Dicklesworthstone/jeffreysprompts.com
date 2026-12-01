import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { checkAdminPermission } from "@/lib/admin/permissions";
import { getReportReasonLabel, type ReportQuery } from "@/lib/reporting/report-store";
import {
  createReportRepository, reviewReportSchema, ReportConflictError, ReportCapacityError, ReportStoreUnavailableError,
} from "@/lib/reporting/report-repository";

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
function failure(error: unknown) {
  if (error instanceof ZodError) return adminJson({ error: "invalid_report_request", message: error.issues[0]?.message ?? "Invalid report request." }, { status: 400 });
  if (error instanceof SyntaxError) return adminJson({ error: "invalid_json", message: "Invalid JSON body." }, { status: 400 });
  if (error instanceof ReportConflictError) return adminJson({ error: "report_conflict", message: error.message, reportId: error.reportId }, { status: 409 });
  if (error instanceof ReportCapacityError) return adminJson({ error: "report_capacity", message: error.message }, { status: 409 });
  if (error instanceof ReportStoreUnavailableError) return adminJson({ error: "report_store_unavailable", message: error.message }, {
    status: 503, headers: { "Retry-After": "5" },
  });
  return adminJson({ error: "internal_error", message: "Unable to access reports." }, { status: 500 });
}

/** Return a complete page, its filtered total, and queue stats from one snapshot. */
export async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.view_reported");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  try {
    const params = request.nextUrl.searchParams;
    const parsedPage = Number.parseInt(params.get("page") ?? "1", 10);
    const parsedLimit = Number.parseInt(params.get("limit") ?? "20", 10);
    const query: ReportQuery = {
      status: (params.get("status") ?? "pending") as ReportQuery["status"],
      contentType: (params.get("contentType") ?? "all") as ReportQuery["contentType"],
      reason: (params.get("reason") ?? "all") as ReportQuery["reason"],
      priority: (params.get("priority") ?? "all") as ReportQuery["priority"],
      sort: (params.get("sort") ?? "priority") as ReportQuery["sort"],
      page: Number.isSafeInteger(parsedPage) ? Math.min(1_000_000, Math.max(1, parsedPage)) : 1,
      limit: Number.isSafeInteger(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20,
    };
    const result = await createReportRepository().query(query);
    const reports = result.reports.map(report => ({
      id: report.id, version: report.version, contentType: report.contentType, contentId: report.contentId,
      contentTitle: report.contentTitle ?? "Untitled content",
      contentAuthor: { id: "unknown", email: "unknown", name: "Unknown author" },
      reporter: {
        id: report.reporter.id, email: report.reporter.email ?? "anonymous", name: report.reporter.name ?? "Anonymous",
      },
      reason: report.reason, reasonLabel: getReportReasonLabel(report.reason), details: report.details ?? "",
      status: report.status, createdAt: report.createdAt, reviewedAt: report.reviewedAt ?? null,
      reviewedBy: report.reviewedBy ?? null, action: report.action ?? null,
      reviewNotes: report.reviewNotes ?? null, priority: report.priority,
    }));
    return adminJson({ reports, pagination: result.pagination, stats: result.stats });
  } catch (error) { return failure(error); }
}

/** Record a disposition; this does not alter the registry or premium accounts. */
export async function PUT(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  try {
    const input = reviewReportSchema.parse(await request.json());
    const updated = await createReportRepository().review({ ...input, reviewerId: auth.role });
    if (!updated) return adminJson({ error: "report_not_found", message: "Report not found." }, { status: 404 });
    return adminJson({
      success: true, reportId: updated.id, version: updated.version, status: updated.status,
      action: updated.action, notes: updated.reviewNotes, reviewedBy: updated.reviewedBy,
      processedAt: updated.reviewedAt, message: "Report decision recorded.",
    });
  } catch (error) { return failure(error); }
}

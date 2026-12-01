import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { checkAdminPermission } from "@/lib/admin/permissions";
import {
  createReportRepository, reviewReportsSchema, ReportCapacityError, ReportStoreUnavailableError,
} from "@/lib/reporting/report-repository";

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** Record decisions for selected pending reports in one atomic catalog update. */
export async function POST(request: NextRequest) {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  try {
    const input = reviewReportsSchema.parse(await request.json());
    const results = await createReportRepository().reviewMany({ ...input, reviewerId: auth.role });
    const succeeded = results.filter(result => result.success).length;
    return adminJson({
      success: true, results,
      summary: { total: results.length, succeeded, failed: results.length - succeeded },
      message: "Recorded decisions for " + succeeded + " of " + results.length + " reports.",
    });
  } catch (error) {
    if (error instanceof ZodError) return adminJson({ error: "invalid_report_request", message: error.issues[0]?.message ?? "Invalid report request." }, { status: 400 });
    if (error instanceof SyntaxError) return adminJson({ error: "invalid_json", message: "Invalid JSON body." }, { status: 400 });
    if (error instanceof ReportCapacityError) return adminJson({ error: "report_capacity", message: error.message }, { status: 409 });
    if (error instanceof ReportStoreUnavailableError) return adminJson({ error: "report_store_unavailable", message: error.message }, {
      status: 503, headers: { "Retry-After": "5" },
    });
    return adminJson({ error: "internal_error", message: "Unable to record report decisions." }, { status: 500 });
  }
}

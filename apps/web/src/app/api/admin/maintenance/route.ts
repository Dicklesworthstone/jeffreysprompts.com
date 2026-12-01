import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { z, ZodError } from "zod";
import { checkAdminPermission } from "@/lib/admin/permissions";
import {
  createMaintenance, createMaintenanceSchema, getMaintenance, listMaintenance,
  updateMaintenanceStatus, MAINTENANCE_STATUSES, StatusStoreUnavailableError, StatusCapacityError, MaintenanceStateError,
} from "@/lib/status";
import type { ScheduledMaintenance } from "@/lib/status";

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
function failure(error: unknown) {
  if (error instanceof ZodError) return adminJson({ error: error.issues[0]?.message ?? "Invalid maintenance window." }, { status: 400 });
  if (error instanceof SyntaxError) return adminJson({ error: "Invalid JSON body." }, { status: 400 });
  if (error instanceof MaintenanceStateError) return adminJson({ error: "invalid_maintenance_state", message: error.message }, { status: 409 });
  if (error instanceof StatusCapacityError) return adminJson({ error: "status_capacity", message: error.message }, { status: 409 });
  if (error instanceof StatusStoreUnavailableError) {
    return adminJson({ error: "status_unavailable", message: error.message }, { status: 503 });
  }
  return adminJson({ error: "Failed to access maintenance windows." }, { status: 500 });
}

export async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "support.view");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  try {
    const id = request.nextUrl.searchParams.get("id");
    if (id) {
      const maintenance = await getMaintenance(id);
      return maintenance ? adminJson({ maintenance }) : adminJson({ error: "Maintenance not found." }, { status: 404 });
    }
    const status = request.nextUrl.searchParams.get("status");
    const filter = MAINTENANCE_STATUSES.includes(status as ScheduledMaintenance["status"])
      ? status as ScheduledMaintenance["status"] : "all";
    const maintenance = await listMaintenance({ status: filter, limit: 100 });
    return adminJson({ maintenance, total: maintenance.length });
  } catch (error) { return failure(error); }
}

export async function POST(request: NextRequest) {
  const auth = checkAdminPermission(request, "support.manage");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  try {
    const input = createMaintenanceSchema.parse(await request.json());
    const maintenance = await createMaintenance(input);
    return adminJson({ success: true, maintenance }, { status: 201 });
  } catch (error) { return failure(error); }
}

export async function PUT(request: NextRequest) {
  const auth = checkAdminPermission(request, "support.manage");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  try {
    const input = z.object({
      maintenanceId: z.string().min(1).max(200), status: z.enum(MAINTENANCE_STATUSES),
    }).parse(await request.json());
    const maintenance = await updateMaintenanceStatus(input.maintenanceId, input.status);
    return maintenance ? adminJson({ success: true, maintenance })
      : adminJson({ error: "Maintenance not found." }, { status: 404 });
  } catch (error) { return failure(error); }
}

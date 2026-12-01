import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { ZodError } from "zod";
import { checkAdminPermission } from "@/lib/admin/permissions";
import {
  createIncident, updateIncident, getIncident, listIncidents, getIncidentStats,
  createIncidentSchema, updateIncidentSchema, StatusStoreUnavailableError, StatusCapacityError, IncidentUpdateLimitError,
} from "@/lib/status";

function adminJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function failure(error: unknown) {
  if (error instanceof ZodError) return adminJson({ error: error.issues[0]?.message ?? "Invalid incident." }, { status: 400 });
  if (error instanceof SyntaxError) return adminJson({ error: "Invalid JSON body." }, { status: 400 });
  if (error instanceof IncidentUpdateLimitError) return adminJson({ error: error.message }, { status: 409 });
  if (error instanceof StatusCapacityError) return adminJson({ error: "status_capacity", message: error.message }, { status: 409 });
  if (error instanceof StatusStoreUnavailableError) {
    return adminJson({ error: "status_unavailable", message: error.message }, { status: 503 });
  }
  return adminJson({ error: "Failed to access incidents." }, { status: 500 });
}

export async function GET(request: NextRequest) {
  const auth = checkAdminPermission(request, "support.view");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const params = request.nextUrl.searchParams;
    if (params.get("action") === "stats") return adminJson({ stats: await getIncidentStats() });
    const id = params.get("id");
    if (id) {
      const incident = await getIncident(id);
      return incident ? adminJson({ incident }) : adminJson({ error: "Incident not found." }, { status: 404 });
    }
    const incidents = await listIncidents({ limit: 100 });
    return adminJson({ incidents, total: incidents.length });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: NextRequest) {
  const auth = checkAdminPermission(request, "support.manage");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const input = createIncidentSchema.parse(await request.json());
    const incident = await createIncident(input);
    return adminJson({ success: true, incident });
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(request: NextRequest) {
  const auth = checkAdminPermission(request, "support.manage");
  if (!auth.ok) return adminJson({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });

  try {
    const input = updateIncidentSchema.parse(await request.json());
    // Impact and timeline publish together, including when two admins edit the
    // same incident. Invalid or unavailable writes never leave a partial update.
    const incident = await updateIncident(input);
    return incident ? adminJson({ success: true, incident })
      : adminJson({ error: "Incident not found." }, { status: 404 });
  } catch (error) {
    return failure(error);
  }
}

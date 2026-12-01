import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { listIncidents, getIncident, INCIDENT_STATUSES, StatusStoreUnavailableError } from "@/lib/status";
import type { IncidentStatus } from "@/lib/status";

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const status = searchParams.get("status") ?? "all";
  const parsedLimit = parseInt(searchParams.get("limit") ?? "20", 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 20;
  const id = searchParams.get("id");
  const cacheHeaders = { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60" };

  try {
    if (id) {
      const incident = await getIncident(id);
      if (!incident) return NextResponse.json({ error: "Incident not found." }, { status: 404, headers: { "Cache-Control": "no-store" } });
      return NextResponse.json({ incident }, { headers: cacheHeaders });
    }
    const statusFilter = INCIDENT_STATUSES.includes(status as IncidentStatus) ? status as IncidentStatus : "all";
    const incidents = await listIncidents({ status: statusFilter, limit });
    return NextResponse.json({ incidents, total: incidents.length }, { headers: cacheHeaders });
  } catch (error) {
    return NextResponse.json(
      { error: "status_unavailable", message: "Incident history is temporarily unavailable." },
      { status: error instanceof StatusStoreUnavailableError ? 503 : 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

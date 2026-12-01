import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST, PUT } from "./route";
import { POST as createIncident } from "../incidents/route";
import { GET as publicIncidents } from "../../status/incidents/route";
import { GET as publicStatus } from "../../status/route";

const token = "status-test-admin-token";
const body = {
  title: "Registry maintenance", description: "Catalog replacement", affectedComponents: ["registry"],
  scheduledStart: "2099-01-01T01:00:00Z", scheduledEnd: "2099-01-01T02:00:00Z",
};

function request(method: string, payload?: unknown, query = "", authenticated = true) {
  return new NextRequest("http://localhost/api/admin/maintenance" + query, {
    method, headers: {
      "content-type": "application/json",
      ...(authenticated ? { authorization: "Bearer " + token } : {}),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)["__jfp_incident_store__"];
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_ADMIN_TOKEN", token);
  vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

it("requires support-management permission for writes", async () => {
  expect((await POST(request("POST", body, "", false))).status).toBe(401);
  vi.stubEnv("JFP_ADMIN_ROLE", "moderator");
  expect((await POST(request("POST", body))).status).toBe(403);
});

it("publishes maintenance through the status API and completes it automatically", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
  const response = await POST(request("POST", body));
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const { maintenance } = await response.json();
  const listed = await GET(request("GET", undefined, "?status=scheduled"));
  expect((await listed.json()).maintenance).toMatchObject([{ id: maintenance.id, status: "scheduled" }]);
  const upcoming = await publicStatus(new Request("http://localhost/api/status"));
  expect((await upcoming.json()).upcomingMaintenance).toMatchObject([{ id: maintenance.id }]);

  vi.setSystemTime(new Date("2099-01-01T01:30:00Z"));
  const active = await publicStatus(new Request("http://localhost/api/status"));
  const summary = await active.json();
  expect(summary.activeMaintenance).toMatchObject([{ id: maintenance.id, status: "in_progress" }]);
  expect(summary.components.find((component: { name: string }) => component.name === "registry").status).toBe("maintenance");

  vi.setSystemTime(new Date("2099-01-01T02:00:00Z"));
  const finished = await GET(request("GET", undefined, "?status=completed"));
  expect((await finished.json()).maintenance).toMatchObject([{ id: maintenance.id, status: "completed" }]);
  const restarted = await PUT(request("PUT", { maintenanceId: maintenance.id, status: "in_progress" }));
  expect(restarted.status).toBe(409);
  expect((await restarted.json()).error).toBe("invalid_maintenance_state");
});

it("validates maintenance windows and supports early completion", async () => {
  expect((await POST(request("POST", { ...body, scheduledEnd: body.scheduledStart }))).status).toBe(400);
  expect((await POST(request("POST", { ...body, scheduledStart: "invalid" }))).status).toBe(400);
  const created = await POST(request("POST", body));
  const { maintenance } = await created.json();
  expect((await PUT(request("PUT", { maintenanceId: maintenance.id, status: "unknown" }))).status).toBe(400);
  const completed = await PUT(request("PUT", { maintenanceId: maintenance.id, status: "completed" }));
  expect((await completed.json()).maintenance.status).toBe("completed");
  expect((await GET(request("GET", undefined, "?id=" + maintenance.id))).status).toBe(200);
  expect((await PUT(request("PUT", { maintenanceId: "missing", status: "completed" }))).status).toBe(404);
});

it("awaits durable writes before publishing records to public incident readers", async () => {
  const response = await createIncident(request("POST", {
    title: "API outage", impact: "critical", affectedComponents: ["api"], message: "Investigating.",
  }));
  const { incident } = await response.json();
  const read = await publicIncidents(new NextRequest("http://localhost/api/status/incidents?id=" + incident.id));
  expect((await read.json()).incident).toEqual(incident);
  const summary = await publicStatus(new Request("http://localhost/api/status"));
  expect((await summary.json()).components.find((component: { name: string }) => component.name === "api").status).toBe("major_outage");
});

it("returns noncacheable 503 responses instead of success or all-clear when storage is missing", async () => {
  vi.stubEnv("NODE_ENV", "production");
  for (const response of await Promise.all([
    POST(request("POST", body)),
    GET(request("GET")),
    publicIncidents(new NextRequest("http://localhost/api/status/incidents")),
    publicStatus(new Request("http://localhost/api/status?quick=true")),
  ])) {
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await response.json()).error).toBe("status_unavailable");
  }
});

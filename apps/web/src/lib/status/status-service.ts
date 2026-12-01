/**
 * Combines live health checks with durable incident and maintenance records.
 */
import { runReadyChecks, runStatusChecks } from "@/lib/health/checks";
import { getActiveIncidents, getActiveMaintenance, getMaintenanceSchedule } from "./incident-repository";
import type {
  ComponentStatus, ComponentStatusLevel, Incident, ScheduledMaintenance, SystemStatusLevel, StatusSummary,
} from "./types";

const COMPONENTS = [
  { name: "web", displayName: "Web Application" },
  { name: "api", displayName: "API" },
  { name: "registry", displayName: "Prompt Registry" },
] as const;

function getIncidentStatus(incidents: Incident[]): SystemStatusLevel | null {
  if (incidents.some(incident => incident.impact === "critical")) return "major_outage";
  if (incidents.some(incident => incident.impact === "major")) return "partial_outage";
  if (incidents.length > 0) return "degraded";
  return null;
}

function deriveSystemStatus(components: ComponentStatus[], incidents: Incident[]): SystemStatusLevel {
  // Scheduled work must never hide an unrelated outage.
  const incidentStatus = getIncidentStatus(incidents);
  if (incidentStatus === "major_outage" || components.some(component => component.status === "major_outage")) return "major_outage";
  if (incidentStatus === "partial_outage" || components.some(component => component.status === "partial_outage")) return "partial_outage";
  if (incidentStatus || components.some(component => component.status === "degraded")) return "degraded";
  if (components.some(component => component.status === "maintenance")) return "maintenance";
  return "operational";
}

function getStatusMessage(status: SystemStatusLevel): string {
  switch (status) {
    case "operational": return "All systems operational";
    case "degraded": return "Some systems are experiencing issues";
    case "partial_outage": return "Partial system outage";
    case "major_outage": return "Major system outage";
    case "maintenance": return "Scheduled maintenance in progress";
  }
}

function componentStatuses(
  checks: Awaited<ReturnType<typeof runStatusChecks>>["checks"],
  incidents: Incident[],
  maintenance: ScheduledMaintenance[],
): ComponentStatus[] {
  const now = new Date().toISOString();
  const maintenanceComponents = new Set(maintenance.flatMap(record => record.affectedComponents));
  return COMPONENTS.map(component => {
    const check = checks[component.name];
    const incidentStatus = getIncidentStatus(incidents.filter(incident => incident.affectedComponents.includes(component.name)));
    const status: ComponentStatusLevel = incidentStatus ??
      (check && !check.ok ? "degraded" : maintenanceComponents.has(component.name) ? "maintenance" : "operational");
    return { name: component.name, displayName: component.displayName, status,
      latencyMs: check?.durationMs, lastChecked: now };
  });
}

export async function getStatusSummary(): Promise<StatusSummary> {
  const [health, activeIncidents, maintenance] = await Promise.all([
    runStatusChecks(), getActiveIncidents(), getMaintenanceSchedule(),
  ]);
  const components = componentStatuses(health.checks, activeIncidents, maintenance.active);
  const derived = deriveSystemStatus(components, activeIncidents);
  const status = health.status === "degraded" && (derived === "operational" || derived === "maintenance")
    ? "degraded" : derived === "operational" && maintenance.active.length > 0 ? "maintenance" : derived;
  return {
    status, message: getStatusMessage(status), components, activeIncidents,
    activeMaintenance: maintenance.active, upcomingMaintenance: maintenance.upcoming,
    updatedAt: new Date().toISOString(),
  };
}

export async function getQuickStatus(): Promise<{ status: SystemStatusLevel; message: string }> {
  const [health, incidents, maintenance] = await Promise.all([
    runReadyChecks(), getActiveIncidents(), getActiveMaintenance(),
  ]);
  const status = getIncidentStatus(incidents) ??
    (health.status === "degraded" ? "degraded" : maintenance.length > 0 ? "maintenance" : "operational");
  return { status, message: getStatusMessage(status) };
}

export async function getComponentStatus(componentName: string): Promise<ComponentStatus | null> {
  const [health, incidents, maintenance] = await Promise.all([
    runStatusChecks(), getActiveIncidents(), getActiveMaintenance(),
  ]);
  return componentStatuses(health.checks, incidents, maintenance)
    .find(component => component.name === componentName) ?? null;
}

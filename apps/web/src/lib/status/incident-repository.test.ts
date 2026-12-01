/** @vitest-environment node */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createStatusRepository, StatusStoreUnavailableError, StatusCapacityError, MaintenanceStateError } from "./incident-repository";

const config = { url: "https://status.example.test", token: "test-token" };
const incidentInput = { title: "API outage", impact: "critical" as const, affectedComponents: ["api"], message: "Investigating." };
const windowInput = {
  title: "Registry maintenance", description: "Replacing the catalog.",
  affectedComponents: ["registry"], scheduledStart: "2099-01-01T01:00:00Z", scheduledEnd: "2099-01-01T02:00:00Z",
};

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)["__jfp_incident_store__"];
  vi.stubEnv("NODE_ENV", "test");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("never substitutes local state for missing production storage or a configured outage", async () => {
  const local = createStatusRepository({});
  await local.createIncident(incidentInput);
  vi.stubEnv("NODE_ENV", "production");
  const production = createStatusRepository({});
  await expect(production.getActiveIncidents()).rejects.toBeInstanceOf(StatusStoreUnavailableError);
  await expect(production.createIncident(incidentInput)).rejects.toBeInstanceOf(StatusStoreUnavailableError);
  await expect(production.createMaintenance(windowInput)).rejects.toBeInstanceOf(StatusStoreUnavailableError);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Unavailable" }, { status: 503 })));
  await expect(createStatusRepository(config).getIncident("outage")).rejects.toBeInstanceOf(StatusStoreUnavailableError);
  await expect(createStatusRepository(config).getMaintenanceSchedule()).rejects.toBeInstanceOf(StatusStoreUnavailableError);
});

it("keeps an old unresolved outage visible beyond the history page", async () => {
  const repository = createStatusRepository({});
  const outage = await repository.createIncident(incidentInput);
  for (let index = 0; index < 55; index++) {
    const fixed = await repository.createIncident({ ...incidentInput, title: "Resolved " + index });
    await repository.updateIncident({ incidentId: fixed.id, status: "resolved", message: "Restored." });
  }
  expect(await repository.listIncidents()).toHaveLength(50);
  expect(await repository.getActiveIncidents()).toEqual([outage]);
  expect(await repository.getIncidentStats()).toMatchObject({ total: 56, active: 1, resolved: 55 });
});

it("validates complete mutations before changing impact or timeline", async () => {
  const repository = createStatusRepository({});
  const outage = await repository.createIncident(incidentInput);
  await expect(repository.updateIncident({ incidentId: outage.id, impact: "minor", status: "resolved" })).rejects.toThrow();
  expect(await repository.getIncident(outage.id)).toEqual(outage);
  await repository.updateIncident({ incidentId: outage.id, status: "resolved", message: "Restored." });
  const reopened = await repository.updateIncident({ incidentId: outage.id, status: "investigating", message: "Recurrence." });
  expect(reopened).toMatchObject({ status: "investigating", resolvedAt: null });
  expect(reopened?.updates).toHaveLength(3);
  await expect(repository.createMaintenance({ ...windowInput, scheduledEnd: windowInput.scheduledStart })).rejects.toThrow();
});

it("uses actual window times, including offsets, without needing a background scheduler", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
  const repository = createStatusRepository({});
  const window = await repository.createMaintenance({
    ...windowInput, scheduledStart: "2098-12-31T20:00:00-05:00", scheduledEnd: "2098-12-31T21:00:00-05:00",
  });
  expect(window.status).toBe("scheduled");
  expect((await repository.getMaintenanceSchedule()).upcoming).toHaveLength(1);
  vi.setSystemTime(new Date("2099-01-01T01:00:00Z"));
  expect((await repository.getMaintenanceSchedule()).active).toMatchObject([{ id: window.id, status: "in_progress" }]);
  vi.setSystemTime(new Date("2099-01-01T02:00:00Z"));
  expect(await repository.getActiveMaintenance()).toEqual([]);
  expect(await repository.listMaintenance({ status: "completed" })).toMatchObject([{ id: window.id, status: "completed" }]);
  await expect(repository.updateMaintenanceStatus(window.id, "in_progress")).rejects.toBeInstanceOf(MaintenanceStateError);
  expect(await repository.getMaintenance(window.id)).toMatchObject({ status: "completed" });
});

it("rejects oversized timeline mutations before changing incident impact", async () => {
  const repository = createStatusRepository({});
  const incident = await repository.createIncident(incidentInput);
  await repository.updateIncident({ incidentId: incident.id, status: "identified", message: "🙂".repeat(4000) });
  const previous = await repository.getIncident(incident.id);
  await expect(repository.updateIncident({ incidentId: incident.id, impact: "minor",
    status: "monitoring", message: "🙂".repeat(4500) })).rejects.toBeInstanceOf(StatusCapacityError);
  expect(await repository.getIncident(incident.id)).toEqual(previous);
  expect(await repository.getActiveIncidents()).toHaveLength(1);
});

it("keeps room to resolve an incident after its active timeline reaches capacity", async () => {
  const repository = createStatusRepository({});
  const incident = await repository.createIncident(incidentInput);
  for (const size of [1000, 100, 1]) {
    for (let index = 0; index < 300; index++) {
      try {
        await repository.updateIncident({ incidentId: incident.id, status: "monitoring", message: "u".repeat(size) });
      } catch (error) {
        expect(error).toBeInstanceOf(StatusCapacityError);
        break;
      }
    }
  }
  await expect(repository.updateIncident({ incidentId: incident.id, status: "monitoring", message: "u" }))
    .rejects.toBeInstanceOf(StatusCapacityError);
  await expect(repository.updateIncident({ incidentId: incident.id, status: "resolved", message: "Restored." }))
    .resolves.toMatchObject({ status: "resolved" });
  expect(await repository.getActiveIncidents()).toEqual([]);
});

it("admits active records only within capacity and releases elapsed maintenance slots", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
  const repository = createStatusRepository({});
  const incidents = [];
  for (let index = 0; index < 100; index++) incidents.push(await repository.createIncident(incidentInput));
  await expect(repository.createIncident(incidentInput)).rejects.toBeInstanceOf(StatusCapacityError);
  await repository.updateIncident({ incidentId: incidents[0].id, status: "resolved", message: "Fixed." });
  await repository.createIncident(incidentInput);
  await expect(repository.updateIncident({ incidentId: incidents[0].id, impact: "minor",
    status: "investigating", message: "Recurrence." })).rejects.toBeInstanceOf(StatusCapacityError);
  expect(await repository.getIncident(incidents[0].id)).toMatchObject({ status: "resolved", impact: "critical" });
  expect(await repository.getActiveIncidents()).toHaveLength(100);
  for (let index = 0; index < 100; index++) await repository.createMaintenance(windowInput);
  await expect(repository.createMaintenance(windowInput)).rejects.toBeInstanceOf(StatusCapacityError);
  vi.setSystemTime(new Date("2099-01-01T02:00:00Z"));
  expect(await repository.getUpcomingMaintenance()).toEqual([]);
  const next = await repository.createMaintenance({ ...windowInput,
    scheduledStart: "2099-01-01T03:00:00Z", scheduledEnd: "2099-01-01T04:00:00Z" });
  expect((await repository.getUpcomingMaintenance()).map(record => record.id)).toEqual([next.id]);
});

const redisServer = process.env.JFP_TEST_REDIS_SERVER;
const redisCli = process.env.JFP_TEST_REDIS_CLI;
const run = promisify(execFile);
describe.skipIf(!redisServer || !redisCli)("status with real Redis", () => {
  let server: ReturnType<typeof spawn>;
  let connection: string[];

  async function command(args: Array<string | number>) {
    const { stdout } = await run(redisCli!, [...connection, "-2", "--json", ...args.map(String)]);
    return JSON.parse(stdout);
  }

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-status-test-"));
    let listen = ["--port", "0", "--unixsocket", join(directory, "redis.sock")];
    connection = ["-s", join(directory, "redis.sock")];
    if (process.env.JFP_TEST_REDIS_TRANSPORT === "tcp") {
      const probe = createServer();
      probe.listen(0, "127.0.0.1");
      await once(probe, "listening");
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("No free port");
      const port = String(address.port);
      const closed = once(probe, "close");
      probe.close();
      await closed;
      listen = ["--bind", "127.0.0.1", "--port", port];
      connection = ["-h", "127.0.0.1", "-p", port];
    }
    server = spawn(redisServer!, [...listen, "--save", "", "--appendonly", "no", "--dir", directory]);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("exit", code => reject(new Error("Redis exited: " + code)));
      server.stdout?.on("data", (data: Buffer) => {
        if (data.toString().includes("Ready to accept connections")) resolve();
      });
    });
  });
  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
  });
  beforeEach(async () => {
    await command(["FLUSHDB"]);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const args: Array<string | number> = JSON.parse(String(init.body));
      try { return Response.json({ result: await command(args) }); }
      catch { return Response.json({ error: "Redis command failed" }); }
    });
  });

  it("shares durable incidents across independent clients and preserves competing updates", async () => {
    const writer = createStatusRepository(config);
    const reader = createStatusRepository(config);
    const incident = await writer.createIncident(incidentInput);
    expect(await reader.getIncident(incident.id)).toEqual(incident);
    await Promise.all([
      ...Array.from({ length: 6 }, (_, index) => (index % 2 ? reader : writer).updateIncident({
        incidentId: incident.id, status: "identified", message: "Investigation update " + index,
      })),
      reader.updateIncident({ incidentId: incident.id, impact: "major" }),
    ]);
    const current = await createStatusRepository(config).getIncident(incident.id);
    expect(current?.impact).toBe("major");
    expect(current?.updates).toHaveLength(7);
    expect(new Set(current?.updates.map(update => update.message)).size).toBe(7);
    expect(await reader.getActiveIncidents()).toEqual([current]);
    await writer.updateIncident({ incidentId: incident.id, status: "resolved", message: "Restored.", impact: "minor" });
    expect(await reader.getActiveIncidents()).toEqual([]);
    expect(await reader.getIncidentStats()).toEqual({ total: 1, active: 0, resolved: 1, last30Days: 1 });
    expect(await reader.listIncidents({ status: "resolved" })).toMatchObject([{ id: incident.id, impact: "minor" }]);
    await reader.updateIncident({ incidentId: incident.id, status: "investigating", message: "Recurrence." });
    expect(await writer.getIncident(incident.id)).toMatchObject({ resolvedAt: null });
    expect(await writer.getIncidentStats()).toMatchObject({ active: 1, resolved: 0 });
  });

  it("keeps active outages independent of historical listing limits", async () => {
    const repository = createStatusRepository(config);
    const outage = await repository.createIncident(incidentInput);
    for (let index = 0; index < 52; index++) {
      const resolved = await repository.createIncident({ ...incidentInput, title: "Resolved " + index });
      await repository.updateIncident({ incidentId: resolved.id, status: "resolved", message: "Fixed." });
    }
    expect((await repository.listIncidents()).some(record => record.id === outage.id)).toBe(false);
    expect(await createStatusRepository(config).getActiveIncidents()).toEqual([outage]);
  });

  it("persists maintenance and derives active and completed windows on any worker", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
    const writer = createStatusRepository(config);
    const reader = createStatusRepository(config);
    const window = await writer.createMaintenance(windowInput);
    for (let index = 0; index < 25; index++) {
      await writer.createMaintenance({ ...windowInput, title: "Later " + index,
        scheduledStart: "2099-02-01T01:00:00Z", scheduledEnd: "2099-02-01T02:00:00Z" });
    }
    expect((await reader.getUpcomingMaintenance())[0].id).toBe(window.id);
    vi.setSystemTime(new Date("2099-01-01T01:15:00Z"));
    expect(await reader.getActiveMaintenance()).toMatchObject([{ id: window.id, status: "in_progress" }]);
    expect((await reader.getUpcomingMaintenance()).some(record => record.id === window.id)).toBe(false);
    vi.setSystemTime(new Date("2099-01-01T02:00:00Z"));
    expect(await reader.getActiveMaintenance()).toEqual([]);
    expect(await reader.listMaintenance({ status: "completed" })).toMatchObject([{ id: window.id, status: "completed" }]);
    expect(await writer.getMaintenance(window.id)).toMatchObject({ status: "completed" });
  });


  it("atomically admits only one competing creation into the final active slot", async () => {
    const repository = createStatusRepository(config);
    const incidents = [];
    for (let index = 0; index < 99; index++) incidents.push(await repository.createIncident(incidentInput));
    const results = await Promise.allSettled([
      repository.createIncident(incidentInput), createStatusRepository(config).createIncident(incidentInput),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toMatchObject([{ reason: expect.any(StatusCapacityError) }]);
    expect(await repository.getActiveIncidents()).toHaveLength(100);
    expect(await repository.getIncidentStats()).toMatchObject({ total: 100, active: 100 });
    await repository.updateIncident({ incidentId: incidents[0].id, status: "resolved", message: "Restored." });
    await repository.updateIncident({ incidentId: incidents[0].id, status: "investigating", message: "Recurrence." });
    expect(await repository.getActiveIncidents()).toHaveLength(100);
  }, 15_000);

  it("rejects corrupt indexes before a write and corrupt records before publishing status", async () => {
    const repository = createStatusRepository(config);
    const incident = await repository.createIncident(incidentInput);
    await command(["SET", "jfp:{status:v1}:incidents:resolved", "wrong-type"]);
    await expect(repository.updateIncident({ incidentId: incident.id, impact: "minor", status: "resolved", message: "Done." }))
      .rejects.toBeInstanceOf(StatusStoreUnavailableError);
    expect(await repository.getIncident(incident.id)).toEqual(incident);
    await command(["HSET", "jfp:{status:v1}:incidents", incident.id, JSON.stringify({ ...incident, id: "different" })]);
    await expect(repository.getActiveIncidents()).rejects.toBeInstanceOf(StatusStoreUnavailableError);
  });
});

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as memory from "./incident-store";
import type { Incident, IncidentImpact, IncidentStatus, ScheduledMaintenance } from "./types";

export const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export const INCIDENT_IMPACTS = ["none", "minor", "major", "critical"] as const;
export const MAINTENANCE_STATUSES = ["scheduled", "in_progress", "completed"] as const;

const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const components = z.array(z.string().trim().min(1).max(64)).max(32);
const title = z.string().trim().min(1).max(200);
const message = z.string().trim().min(1).max(10_000);
const id = z.string().min(1).max(200);

export const createIncidentSchema = z.object({
  title, impact: z.enum(INCIDENT_IMPACTS), affectedComponents: components.default([]), message,
});
export const updateIncidentSchema = z.object({
  incidentId: id, impact: z.enum(INCIDENT_IMPACTS).optional(),
  status: z.enum(INCIDENT_STATUSES).optional(), message: message.optional(),
}).refine(value => (value.status === undefined) === (value.message === undefined), {
  message: "Status updates require both status and message.",
});
export const createMaintenanceSchema = z.object({
  title, description: z.string().trim().max(10_000), affectedComponents: components.default([]),
  scheduledStart: timestamp, scheduledEnd: timestamp,
}).refine(value => value.scheduledEnd > value.scheduledStart, {
  message: "Maintenance must end after it starts.",
});

const incidentSchema = createIncidentSchema.omit({ message: true }).extend({
  id, status: z.enum(INCIDENT_STATUSES), createdAt: timestamp, resolvedAt: timestamp.nullable(),
  updates: z.array(z.object({ id, status: z.enum(INCIDENT_STATUSES), message, createdAt: timestamp })).min(1).max(1000),
}).refine(value => (value.status === "resolved") === (value.resolvedAt !== null));
const maintenanceSchema = createMaintenanceSchema.safeExtend({
  id, status: z.enum(MAINTENANCE_STATUSES), createdAt: timestamp,
});

export class StatusStoreUnavailableError extends Error {
  constructor() {
    super("Incident and maintenance information is temporarily unavailable. Please try again later.");
    this.name = "StatusStoreUnavailableError";
  }
}
export class MaintenanceStateError extends Error {
  constructor() {
    super("This maintenance window has already ended. Schedule a new window to restart maintenance.");
    this.name = "MaintenanceStateError";
  }
}
export class IncidentUpdateLimitError extends Error {
  constructor() {
    super("This incident has reached its limit of 1,000 updates.");
    this.name = "IncidentUpdateLimitError";
  }
}

type IncidentInput = z.input<typeof createIncidentSchema>;
type IncidentMutation = z.input<typeof updateIncidentSchema>;
type MaintenanceInput = z.input<typeof createMaintenanceSchema>;
type MaintenanceStatus = ScheduledMaintenance["status"];
type StoredRecord = Incident | ScheduledMaintenance;
type Kind = "incidents" | "maintenance";
const PREFIX = "jfp:{status:v1}:";
// A complete active read and a 100-record history page stay below the shared
// Redis transport's 8 MiB response ceiling, including JSON string escaping.
const MAX_ACTIVE_RECORDS = 100;
const MAX_RECORD_BYTES = 32 * 1024;
// Keep room for a final resolution even after an active timeline reaches its
// publishing limit. Resolving an outage must not require discarding its history.
const MAX_OPEN_INCIDENT_BYTES = MAX_RECORD_BYTES - 2 * 1024;

export class StatusCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatusCapacityError";
  }
}

function encodedRecord(record: StoredRecord): string {
  const encoded = JSON.stringify(record);
  const maximum = "updates" in record && record.status !== "resolved" ? MAX_OPEN_INCIDENT_BYTES : MAX_RECORD_BYTES;
  if (Buffer.byteLength(encoded, "utf8") > maximum) {
    throw new StatusCapacityError("This status record is too large. Shorten the message or description before publishing.");
  }
  return encoded;
}
function capacityError(kind: Kind): StatusCapacityError {
  return new StatusCapacityError(kind === "incidents"
    ? "At most 100 incidents can be active at once. Resolve an existing incident before opening another."
    : "At most 100 current or future maintenance windows can be scheduled. Complete or cancel an existing window first.");
}
function assertLocalCapacity(kind: Kind, record: StoredRecord) {
  const now = Date.now();
  const nextActive = record.status !== "resolved" && record.status !== "completed" &&
    (!("scheduledEnd" in record) || Date.parse(record.scheduledEnd) > now);
  if (!nextActive) return;
  const active = kind === "incidents" ? memory.getActiveIncidents()
    : memory.listMaintenance({ limit: Number.MAX_SAFE_INTEGER })
      .filter(window => window.status !== "completed" && Date.parse(window.scheduledEnd) > now);
  if (active.length >= MAX_ACTIVE_RECORDS && !active.some(item => item.id === record.id)) throw capacityError(kind);
}

function keys(kind: Kind) {
  const statuses = kind === "incidents" ? INCIDENT_STATUSES : MAINTENANCE_STATUSES;
  return [PREFIX + kind, PREFIX + kind + ":all", PREFIX + kind + ":active",
    PREFIX + kind + ":created", ...statuses.map(status => PREFIX + kind + ":" + status)];
}
function limit(value: number | undefined, fallback: number) {
  return Number.isSafeInteger(value) ? Math.max(1, Math.min(value!, 100)) : fallback;
}
function decode<T extends StoredRecord>(schema: z.ZodType<T>, raw: unknown, expectedId?: string): T {
  try {
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) throw new Error("Missing or oversized status record");
    const record = schema.parse(JSON.parse(raw));
    if (expectedId !== undefined && record.id !== expectedId) throw new Error("Status identity mismatch");
    return record;
  } catch {
    throw new StatusStoreUnavailableError();
  }
}

// Compare and replace the record plus its indexes in one operation. Validate key
// types before writing: a Redis Lua error does not roll back earlier writes.
const WRITE_SCRIPT = `
for index, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind ~= 'none' and kind ~= (index == 1 and 'hash' or 'zset') then
    return redis.error_reply('Invalid status storage type')
  end
end
local previous = redis.call('HGET', KEYS[1], ARGV[1])
if (previous or '') ~= ARGV[2] then return 0 end
local score, created, statusIndex = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local endTime, now, maximum = tonumber(ARGV[8]), tonumber(ARGV[9]), tonumber(ARGV[10])
if not score or not created or not statusIndex or statusIndex < 5 or statusIndex > #KEYS or
    (ARGV[8] ~= '' and not endTime) or not now or not maximum then
  return redis.error_reply('Invalid status index')
end
-- Admit new active records before any write so a successful mutation can never
-- overflow the complete public read. Expired maintenance does not consume space.
local wasActive = redis.call('ZSCORE', KEYS[3], ARGV[1])
if endTime and wasActive and tonumber(wasActive) <= now then wasActive = false end
local willBeActive = ARGV[7] == '1' and (not endTime or endTime > now)
if willBeActive and not wasActive then
  local count = endTime and redis.call('ZCOUNT', KEYS[3], '(' .. ARGV[9], '+inf')
    or redis.call('ZCARD', KEYS[3])
  if count >= maximum then return 2 end
end
local latest = redis.call('ZREVRANGE', KEYS[2], 0, 0, 'WITHSCORES')
if #latest > 0 then score = math.max(score, tonumber(latest[2]) + 1) end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
redis.call('ZADD', KEYS[2], score, ARGV[1])
redis.call('ZADD', KEYS[4], created, ARGV[1])
if ARGV[7] == '1' then redis.call('ZADD', KEYS[3], endTime or score, ARGV[1])
else redis.call('ZREM', KEYS[3], ARGV[1]) end
for index = 5, #KEYS do
  if index == statusIndex then redis.call('ZADD', KEYS[index], endTime or score, ARGV[1])
  else redis.call('ZREM', KEYS[index], ARGV[1]) end
end
return 1
`;

// Return identities with records from a consistent index snapshot. Active reads
// fail explicitly above the ceiling instead of publishing a partial all-clear.
const READ_SCRIPT = `
local count, ids
if #ARGV >= 4 then
  count = redis.call('ZCOUNT', KEYS[2], ARGV[3], ARGV[4])
  ids = redis.call('ZREVRANGEBYSCORE', KEYS[2], ARGV[4], ARGV[3], 'LIMIT', 0, tonumber(ARGV[1]))
else
  count = redis.call('ZCARD', KEYS[2])
  ids = redis.call('ZREVRANGE', KEYS[2], 0, tonumber(ARGV[1]) - 1)
end
if ARGV[2] == 'complete' and count > tonumber(ARGV[1]) then
  return redis.error_reply('Too many active status records')
end
local records = {}
for _, id in ipairs(ids) do
  local value = redis.call('HGET', KEYS[1], id)
  if not value then return redis.error_reply('Missing indexed status record') end
  table.insert(records, {id, value})
end
return records
`;
const STATS_SCRIPT = `
return {redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2]),
  redis.call('ZCARD', KEYS[3]), redis.call('ZCOUNT', KEYS[4], ARGV[1], '+inf')}
`;

function effectiveMaintenance(record: ScheduledMaintenance, now = Date.now()): ScheduledMaintenance {
  if (record.status === "completed") return record;
  const status = now >= Date.parse(record.scheduledEnd) ? "completed"
    : record.status === "in_progress" || now >= Date.parse(record.scheduledStart) ? "in_progress" : "scheduled";
  return { ...record, status };
}

/** Independent repositories share Redis state, including concurrent admin edits. */
export function createStatusRepository(config: { url?: string; token?: string }) {
  const local = !config.url && !config.token && process.env.NODE_ENV !== "production";
  const command = createRedisCommand(config, () => new StatusStoreUnavailableError());

  async function read<T extends StoredRecord>(kind: Kind, schema: z.ZodType<T>, recordId: string) {
    const raw = await command(["HGET", keys(kind)[0], recordId]);
    return raw === null ? null : { raw: raw as string, record: decode(schema, raw, recordId) };
  }
  async function write(kind: Kind, record: StoredRecord, previous = "") {
    const statuses: readonly string[] = kind === "incidents" ? INCIDENT_STATUSES : MAINTENANCE_STATUSES;
    const index = statuses.indexOf(record.status);
    const active = record.status !== "resolved" && record.status !== "completed";
    const recordKeys = keys(kind);
    const endTime = "scheduledEnd" in record ? Date.parse(record.scheduledEnd) : "";
    const now = Date.now();
    const encoded = encodedRecord(record);
    const result = await command(["EVAL", WRITE_SCRIPT, recordKeys.length, ...recordKeys,
      record.id, previous, encoded, now, Date.parse(record.createdAt), index + 5, active ? 1 : 0, endTime, now, MAX_ACTIVE_RECORDS]);
    if (result === 2) throw capacityError(kind);
    if (result !== 0 && result !== 1) throw new StatusStoreUnavailableError();
    return result === 1;
  }
  async function list<T extends StoredRecord>(kind: Kind, schema: z.ZodType<T>, index: string,
    maximum: number, complete = false, range?: [string, string]): Promise<T[]> {
    const result = await command(["EVAL", READ_SCRIPT, 2, keys(kind)[0], PREFIX + kind + ":" + index,
      maximum, complete ? "complete" : "page", ...(range ?? [])]);
    if (!Array.isArray(result)) throw new StatusStoreUnavailableError();
    return result.map((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
        throw new StatusStoreUnavailableError();
      }
      return decode(schema, entry[1], entry[0]);
    });
  }
  async function mutate<T extends StoredRecord>(kind: Kind, schema: z.ZodType<T>, recordId: string,
    apply: (record: T) => T): Promise<T | null> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const current = await read(kind, schema, recordId);
      if (!current) return null;
      const next = schema.parse(apply(current.record));
      if (await write(kind, next, current.raw)) return next;
    }
    throw new StatusStoreUnavailableError();
  }
  async function liveMaintenance(): Promise<ScheduledMaintenance[]> {
    const now = Date.now();
    const records = local ? memory.listMaintenance({ limit: Number.MAX_SAFE_INTEGER })
      .filter(record => record.status !== "completed" && Date.parse(record.scheduledEnd) > now)
      : await list("maintenance", maintenanceSchema, "active", MAX_ACTIVE_RECORDS, true, ["(" + now, "+inf"]);
    return records.map(record => effectiveMaintenance(record, now));
  }

  return {
    async createIncident(input: IncidentInput): Promise<Incident> {
      const valid = createIncidentSchema.parse(input);
      const now = new Date().toISOString();
      const record = incidentSchema.parse({ ...valid, id: randomUUID(), status: "investigating", createdAt: now,
        resolvedAt: null, updates: [{ id: randomUUID(), status: "investigating", message: valid.message, createdAt: now }] });
      if (local) {
        encodedRecord(record);
        assertLocalCapacity("incidents", record);
        return structuredClone(memory.createIncident(valid));
      }
      if (!await write("incidents", record)) throw new StatusStoreUnavailableError();
      return record;
    },
    async getIncident(recordId: string): Promise<Incident | null> {
      return local ? structuredClone(memory.getIncident(recordId))
        : (await read("incidents", incidentSchema, recordId))?.record ?? null;
    },
    async listIncidents(options?: { status?: IncidentStatus | "all"; limit?: number }): Promise<Incident[]> {
      const maximum = limit(options?.limit, 50);
      const status = options?.status && INCIDENT_STATUSES.includes(options.status as IncidentStatus) ? options.status : "all";
      return local ? structuredClone(memory.listIncidents({ status, limit: maximum }))
        : list("incidents", incidentSchema, status, maximum);
    },
    async getActiveIncidents(): Promise<Incident[]> {
      return local ? structuredClone(memory.getActiveIncidents())
        : list("incidents", incidentSchema, "active", MAX_ACTIVE_RECORDS, true);
    },
    async updateIncident(input: IncidentMutation): Promise<Incident | null> {
      const valid = updateIncidentSchema.parse(input);
      const updateId = randomUUID();
      const apply = (current: Incident): Incident => {
        if (valid.impact) current.impact = valid.impact;
        if (valid.status && valid.message) {
          if (current.updates.length >= 1000) throw new IncidentUpdateLimitError();
          const last = Date.parse(current.updates[current.updates.length - 1].createdAt);
          const now = new Date(Math.max(Date.now(), last)).toISOString();
          current.updates.push({ id: updateId, status: valid.status, message: valid.message, createdAt: now });
          current.status = valid.status;
          current.resolvedAt = valid.status === "resolved" ? now : null;
        }
        return current;
      };
      if (local) {
        const current = memory.getIncident(valid.incidentId);
        if (!current) return null;
        const next = incidentSchema.parse(apply(structuredClone(current)));
        encodedRecord(next);
        assertLocalCapacity("incidents", next);
        if (valid.impact) memory.updateIncidentImpact(valid.incidentId, valid.impact);
        if (valid.status && valid.message) memory.addIncidentUpdate({ incidentId: valid.incidentId,
          status: valid.status, message: valid.message });
        return structuredClone(memory.getIncident(valid.incidentId));
      }
      // One optimistic transaction applies impact and timeline together. On a
      // conflict reread and append, so another admin's update is never lost.
      return mutate("incidents", incidentSchema, valid.incidentId, apply);
    },
    async createMaintenance(input: MaintenanceInput): Promise<ScheduledMaintenance> {
      const valid = createMaintenanceSchema.parse(input);
      const record: ScheduledMaintenance = { ...valid, id: randomUUID(), status: "scheduled", createdAt: new Date().toISOString() };
      if (local) {
        encodedRecord(record);
        assertLocalCapacity("maintenance", record);
        return effectiveMaintenance(structuredClone(memory.createMaintenance(valid)));
      }
      if (!await write("maintenance", record)) throw new StatusStoreUnavailableError();
      return effectiveMaintenance(record);
    },
    async getMaintenance(recordId: string): Promise<ScheduledMaintenance | null> {
      const record = local ? structuredClone(memory.getMaintenance(recordId))
        : (await read("maintenance", maintenanceSchema, recordId))?.record ?? null;
      return record && effectiveMaintenance(record);
    },
    async listMaintenance(options?: { status?: MaintenanceStatus | "all"; limit?: number }): Promise<ScheduledMaintenance[]> {
      const maximum = limit(options?.limit, 20);
      if (options?.status === "scheduled" || options?.status === "in_progress") {
        return (await liveMaintenance()).filter(record => record.status === options.status)
          .sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart)).slice(0, maximum);
      }
      if (options?.status === "completed") {
        // Include elapsed windows without depending on a scheduler to wake up a
        // serverless worker and change their stored status.
        const now = Date.now();
        if (local) return structuredClone(memory.listMaintenance({ limit: Number.MAX_SAFE_INTEGER }))
          .map(record => effectiveMaintenance(record, now)).filter(record => record.status === "completed")
          .sort((a, b) => b.scheduledEnd.localeCompare(a.scheduledEnd)).slice(0, maximum);
        const [finished, elapsed] = await Promise.all([
          list("maintenance", maintenanceSchema, "completed", maximum),
          list("maintenance", maintenanceSchema, "active", maximum, false, ["-inf", String(now)]),
        ]);
        return [...finished, ...elapsed].map(record => effectiveMaintenance(record, now))
          .sort((a, b) => b.scheduledEnd.localeCompare(a.scheduledEnd)).slice(0, maximum);
      }
      const records = local ? structuredClone(memory.listMaintenance({ limit: maximum }))
        : await list("maintenance", maintenanceSchema, "all", maximum);
      return records.map(record => effectiveMaintenance(record));
    },
    async getUpcomingMaintenance(): Promise<ScheduledMaintenance[]> {
      return (await liveMaintenance()).filter(record => record.status === "scheduled")
        .sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart));
    },
    async getActiveMaintenance(): Promise<ScheduledMaintenance[]> {
      return (await liveMaintenance()).filter(record => record.status === "in_progress");
    },
    async getMaintenanceSchedule() {
      const records = await liveMaintenance();
      return {
        active: records.filter(record => record.status === "in_progress"),
        upcoming: records.filter(record => record.status === "scheduled")
          .sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart)),
      };
    },
    async updateMaintenanceStatus(recordId: string, status: MaintenanceStatus): Promise<ScheduledMaintenance | null> {
      const valid = z.enum(MAINTENANCE_STATUSES).parse(status);
      const apply = (current: ScheduledMaintenance): ScheduledMaintenance => {
        if (valid !== "completed" && Date.parse(current.scheduledEnd) <= Date.now()) throw new MaintenanceStateError();
        return { ...current, status: valid };
      };
      if (local) {
        const current = memory.getMaintenance(recordId);
        if (!current) return null;
        const next = maintenanceSchema.parse(apply(current));
        encodedRecord(next);
        assertLocalCapacity("maintenance", next);
      }
      const record = local ? structuredClone(memory.updateMaintenanceStatus(recordId, valid))
        : await mutate("maintenance", maintenanceSchema, recordId, apply);
      return record && effectiveMaintenance(record);
    },
    async getIncidentStats() {
      if (local) return memory.getIncidentStats();
      const recordKeys = keys("incidents");
      const values = await command(["EVAL", STATS_SCRIPT, 4, recordKeys[1], recordKeys[2],
        PREFIX + "incidents:resolved", recordKeys[3], Date.now() - 30 * 24 * 60 * 60 * 1000]);
      if (!Array.isArray(values) || values.length !== 4 || values.some(value => !Number.isSafeInteger(value) || value < 0)) {
        throw new StatusStoreUnavailableError();
      }
      return { total: values[0] as number, active: values[1] as number, resolved: values[2] as number, last30Days: values[3] as number };
    },
  };
}

function repository() {
  return createStatusRepository({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
}
export const createIncident = (input: IncidentInput) => repository().createIncident(input);
export const getIncident = (recordId: string) => repository().getIncident(recordId);
export const listIncidents = (options?: { status?: IncidentStatus | "all"; limit?: number }) => repository().listIncidents(options);
export const getActiveIncidents = () => repository().getActiveIncidents();
export const getResolvedIncidents = (maximum = 20) => repository().listIncidents({ status: "resolved", limit: maximum });
export const updateIncident = (input: IncidentMutation) => repository().updateIncident(input);
export const addIncidentUpdate = (input: { incidentId: string; status: IncidentStatus; message: string }) => updateIncident(input);
export const updateIncidentImpact = (incidentId: string, impact: IncidentImpact) => updateIncident({ incidentId, impact });
export const createMaintenance = (input: MaintenanceInput) => repository().createMaintenance(input);
export const getMaintenance = (recordId: string) => repository().getMaintenance(recordId);
export const listMaintenance = (options?: { status?: MaintenanceStatus | "all"; limit?: number }) => repository().listMaintenance(options);
export const getUpcomingMaintenance = () => repository().getUpcomingMaintenance();
export const getActiveMaintenance = () => repository().getActiveMaintenance();
export const getMaintenanceSchedule = () => repository().getMaintenanceSchedule();
export const updateMaintenanceStatus = (recordId: string, status: MaintenanceStatus) => repository().updateMaintenanceStatus(recordId, status);
export const getIncidentStats = () => repository().getIncidentStats();

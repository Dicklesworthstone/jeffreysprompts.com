/** @vitest-environment node */
import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createModerationRepository, enforceUserAccess, ModerationInputError,
  ModerationStoreUnavailableError, ModerationCapacityError, MAX_MODERATION_ACTIONS_PER_USER,
} from "./action-repository";
import { buildModerationAction, createModerationAction, type CreateModerationActionInput } from "./action-store";

const visitor = "88e8ddaa-bc79-4c5d-9a38-c9baa33d76cd";
const submission: CreateModerationActionInput = {
  userId: visitor, actionType: "ban", reason: "spam", performedBy: "admin",
  details: "Repeated spam submissions", internalNotes: "Reviewed the reports.",
};
const config = { url: "https://moderation-redis.test", token: "test-moderation-token" };
const recordsKey = "jfp:{moderation:v1}:records";
// The deployed full-string CAS protocol remains a compatibility fixture.
const LEGACY_WRITE = `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind ~= 'none' and kind ~= 'hash' then return redis.error_reply('Invalid moderation storage type') end
local previous = redis.call('HGET', KEYS[1], ARGV[1]) or ''
if previous ~= ARGV[2] then return 0 end
local owner = redis.call('HGET', KEYS[1], ARGV[4])
if ARGV[6] == 'create' then
  if owner then return redis.error_reply('Moderation action already indexed') end
elseif ARGV[6] == 'reverse' then
  if owner ~= ARGV[5] then return redis.error_reply('Moderation action index mismatch') end
else
  return redis.error_reply('Invalid moderation operation')
end
if ARGV[6] == 'create' then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3], ARGV[4], ARGV[5])
else
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
end
return 1
`;
const userField = "user:" + createHash("sha256").update(visitor).digest("hex");
function clearMemory() {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_moderation_action_store__;
}

describe("moderation repository availability and development behavior", () => {
  beforeEach(() => {
    clearMemory();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("enforces bans across independent callers and preserves audit records after reversal", async () => {
    const first = createModerationRepository({});
    const ban = await first.create(submission);
    expect(await enforceUserAccess(visitor)).toMatchObject({ allowed: false, status: { status: "banned", actionId: ban.id } });
    const second = createModerationRepository({});
    expect(await second.get(ban.id)).toEqual(ban);
    await second.reverse({ actionId: ban.id, userId: visitor, reversedBy: "admin", reason: "Confirmed the appeal" });
    expect(await enforceUserAccess(visitor)).toMatchObject({ allowed: true, status: { status: "active" } });
    expect((await first.state(visitor)).actions).toEqual([expect.objectContaining({
      id: ban.id, reversedBy: "admin", reversalReason: "Confirmed the appeal", reversedAt: expect.any(String),
    })]);
  });

  it("does not lift another active restriction when one action is reversed", async () => {
    const repository = createModerationRepository({});
    const suspension = await repository.create({ ...submission, actionType: "indefinite_suspension" });
    const ban = await repository.create(submission);
    await repository.reverse({ actionId: ban.id, reversedBy: "admin" });
    expect((await repository.state(visitor)).status).toEqual({
      status: "suspended", actionType: "indefinite_suspension", reason: "spam", endsAt: null, actionId: suspension.id,
    });
  });

  it("expires a temporary suspension at its exact end while leaving warnings visible", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const repository = createModerationRepository({});
    const warning = await repository.create({ ...submission, actionType: "warning" });
    await repository.create({ ...submission, actionType: "suspension", durationDays: 1 });
    expect((await repository.state(visitor)).status.status).toBe("suspended");
    vi.setSystemTime(new Date("2030-01-02T00:00:00.000Z"));
    expect(await enforceUserAccess(visitor)).toMatchObject({ allowed: true, status: { status: "warning", actionId: warning.id } });
    expect((await repository.state(visitor)).actions).toHaveLength(2);
  });

  it("protects identity boundaries, original reversal metadata and stored object references", async () => {
    const repository = createModerationRepository({});
    const ban = await repository.create(submission);
    ban.internalNotes = "Mutated by a caller";
    expect((await repository.get(ban.id))?.internalNotes).toBe(submission.internalNotes);
    expect(await repository.reverse({ actionId: ban.id, userId: "different-visitor", reversedBy: "admin" })).toBeNull();
    expect((await repository.state(visitor)).status.status).toBe("banned");
    const reversal = await repository.reverse({ actionId: ban.id, reversedBy: "first-admin", reason: "Reviewed" });
    expect(await repository.reverse({ actionId: ban.id, reversedBy: "second-admin", reason: "Overwrite" })).toEqual(reversal);
  });

  it.each([
    { actionType: "suspension" }, { actionType: "suspension", durationDays: 0 },
    { actionType: "suspension", durationDays: -1 }, { actionType: "suspension", durationDays: 1.5 },
    { actionType: "suspension", durationDays: 3651 }, { actionType: "ban", durationDays: 1 },
    { userId: " other " }, { reason: "made_up_reason" },
  ])("rejects invalid actions before changing state: %j", async changes => {
    const repository = createModerationRepository({});
    await expect(repository.create({ ...submission, ...changes } as CreateModerationActionInput)).rejects.toBeInstanceOf(ModerationInputError);
    expect((await repository.state(visitor)).actions).toHaveLength(0);
  });

  it("reserves enough escaped storage to reverse every accepted action with maximum metadata", async () => {
    const repository = createModerationRepository({});
    const maximumText = "\u0000".repeat(4000);
    const maximumActor = "\u0000".repeat(200);
    const input = { ...submission, details: maximumText, internalNotes: maximumText };
    const accepted: string[] = [];
    for (let index = 0; index < MAX_MODERATION_ACTIONS_PER_USER; index++) {
      try {
        accepted.push((await repository.create(input)).id);
      } catch (error) {
        expect(error).toBeInstanceOf(ModerationCapacityError);
        break;
      }
    }
    expect(accepted.length).toBeGreaterThan(1);
    expect(accepted.length).toBeLessThan(MAX_MODERATION_ACTIONS_PER_USER);

    const fullHistory = (await repository.state(visitor)).actions;
    await expect(repository.create(input)).rejects.toBeInstanceOf(ModerationCapacityError);
    expect((await repository.state(visitor)).actions.map(action => action.id))
      .toEqual(fullHistory.map(action => action.id));

    // The production path must reject a write against the same full history,
    // before sending EVAL or changing the stored audit records.
    const raw = JSON.stringify({ version: 1, userId: visitor, actions: fullHistory });
    const transport = vi.fn().mockResolvedValue(Response.json({ result: raw }));
    vi.stubGlobal("fetch", transport);
    await expect(createModerationRepository(config).create(input)).rejects.toBeInstanceOf(ModerationCapacityError);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(transport.mock.calls[0][1].body)[0]).toBe("HGET");

    for (const actionId of accepted.slice(0, -1)) {
      await repository.reverse({ actionId, reversedBy: maximumActor, reason: maximumText });
    }
    // Exercise the largest production write, not just the development adapter.
    // Sending both documents here would exceed the provider's 10 MiB limit.
    const lastId = accepted[accepted.length - 1];
    const pendingRaw = JSON.stringify({ version: 1, userId: visitor, actions: (await repository.state(visitor)).actions });
    transport.mockReset()
      .mockResolvedValueOnce(Response.json({ result: visitor }))
      .mockResolvedValueOnce(Response.json({ result: pendingRaw }))
      .mockResolvedValueOnce(Response.json({ result: 1 }));
    expect(await createModerationRepository(config).reverse({
      actionId: lastId, reversedBy: maximumActor, reason: maximumText,
    })).toMatchObject({ id: lastId, reversedBy: maximumActor, reversalReason: maximumText });
    expect(transport).toHaveBeenCalledTimes(3);
    const requestBody = String(transport.mock.calls[2][1].body);
    const write = JSON.parse(requestBody);
    expect(write[0]).toBe("EVAL");
    expect(write[5]).toBe(createHash("sha1").update(pendingRaw, "utf8").digest("hex"));
    expect(write[10]).toBe(Buffer.byteLength(pendingRaw, "utf8"));
    expect(Buffer.byteLength(requestBody, "utf8")).toBeLessThan(10 * 1024 * 1024);

    await repository.reverse({ actionId: lastId, reversedBy: maximumActor, reason: maximumText });
    const reversed = await repository.state(visitor);
    expect(reversed.status.status).toBe("active");
    expect(reversed.actions).toHaveLength(accepted.length);
    expect(reversed.actions.every(action =>
      action.reversedAt !== null && action.reversedBy === maximumActor && action.reversalReason === maximumText
    )).toBe(true);
  }, 20_000);

  it("rejects byte-oversized non-ASCII archived histories before writing a new action", async () => {
    const repository = createModerationRepository({});
    const nonAsciiText = "界".repeat(4000);
    for (let index = 0; index < 260; index++) {
      const action = createModerationAction({ ...submission, details: nonAsciiText, internalNotes: nonAsciiText });
      // Model an existing archive. These reversed actions need no reservation,
      // so the actual UTF-8 byte budget must reject them independently.
      action.reversedAt = action.createdAt;
      action.reversedBy = "admin";
    }
    const fullHistory = (await repository.state(visitor)).actions;
    const raw = JSON.stringify({ version: 1, userId: visitor, actions: fullHistory });
    const responseBody = JSON.stringify({ result: raw });
    expect(responseBody.length).toBeLessThan(6 * 1024 * 1024);
    expect(Buffer.byteLength(responseBody, "utf8")).toBeGreaterThan(6 * 1024 * 1024);
    expect(Buffer.byteLength(responseBody, "utf8")).toBeLessThan(8 * 1024 * 1024);

    await expect(repository.create(submission)).rejects.toBeInstanceOf(ModerationCapacityError);
    expect((await repository.state(visitor)).actions.map(action => action.id))
      .toEqual(fullHistory.map(action => action.id));

    const transport = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ result: raw })));
    vi.stubGlobal("fetch", transport);
    const durable = createModerationRepository(config);
    await expect(durable.state(visitor)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    await expect(durable.create(submission)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(2);
    for (const call of transport.mock.calls) expect(JSON.parse(call[1].body)[0]).toBe("HGET");
  });

  it("preserves a full history and still allows reversing an existing action", async () => {
    const first = createModerationAction(submission);
    for (let index = 1; index < MAX_MODERATION_ACTIONS_PER_USER; index++) createModerationAction(submission);
    const repository = createModerationRepository({});
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ModerationCapacityError);
    expect((await repository.state(visitor)).actions).toHaveLength(MAX_MODERATION_ACTIONS_PER_USER);
    expect(await repository.reverse({ actionId: first.id, reversedBy: "admin" })).toMatchObject({ reversedBy: "admin" });
  });

  it("does not use volatile storage for production moderation or enforcement", async () => {
    createModerationAction(submission);
    vi.stubEnv("NODE_ENV", "production");
    const repository = createModerationRepository({});
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    await expect(repository.state(visitor)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    await expect(enforceUserAccess(visitor)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
  });

  it.each([
    { url: config.url }, { token: config.token }, { url: "", token: "" },
    { url: "http://moderation-redis.test", token: config.token },
  ])("rejects partial or unsafe durable configuration without falling back: %j", async settings => {
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    await expect(createModerationRepository(settings).state(visitor)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    "{}", "not json", JSON.stringify({ version: 1, userId: "different", actions: [] }),
    JSON.stringify({ version: 1, userId: visitor, actions: [{ actionType: "ban" }] }),
  ])("fails closed on malformed stored histories: %s", async raw => {
    const transport = vi.fn().mockResolvedValue(Response.json({ result: raw }));
    vi.stubGlobal("fetch", transport);
    const repository = createModerationRepository(config);
    await expect(repository.state(visitor)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("compares the exact retrieved UTF-8 bytes without resending or changing the stored format", async () => {
    const previous = buildModerationAction({ ...submission, details: "雪と café\nOriginal evidence" });
    const raw = JSON.stringify({ version: 1, userId: visitor, actions: [previous] }, null, 2) + "\n";
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ result: raw }))
      .mockResolvedValueOnce(Response.json({ result: 1 }));
    vi.stubGlobal("fetch", transport);
    const created = await createModerationRepository(config).create(submission);
    expect(transport).toHaveBeenCalledTimes(2);
    const command = JSON.parse(transport.mock.calls[1][1].body);
    expect(command[0]).toBe("EVAL");
    expect(command[5]).toBe(createHash("sha1").update(raw, "utf8").digest("hex"));
    expect(command[5]).toMatch(/^[a-f0-9]{40}$/);
    expect(command[10]).toBe(Buffer.byteLength(raw, "utf8"));
    expect(command[10]).toBeGreaterThan(raw.length);
    expect(JSON.parse(command[6])).toEqual({ version: 1, userId: visitor, actions: [created, previous] });
  });

  it("does not replay a write after an unknown acknowledgment", async () => {
    const transport = vi.fn().mockResolvedValueOnce(Response.json({ result: null }))
      .mockResolvedValueOnce(Response.json({ result: "unknown" }));
    vi.stubGlobal("fetch", transport);
    await expect(createModerationRepository(config).create(submission)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

// Run the actual production Lua on an isolated Redis instance. Only the HTTPS
// transport is adapted; persistence, leases and concurrent writes are real.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);
describe.skipIf(!redisServerPath || !redisCliPath)("moderation with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];
  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [
      ...connectionArgs, "-2", "--json", ...args.map(String),
    ], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  async function legacyCreation(value: CreateModerationActionInput) {
    const action = buildModerationAction(value);
    const destination = "user:" + createHash("sha256").update(value.userId).digest("hex");
    const pointer = "action:" + createHash("sha256").update(action.id).digest("hex");
    const raw = await redis(["HGET", recordsKey, destination]);
    if (raw !== null && typeof raw !== "string") throw new Error("Unexpected legacy history");
    const prior = raw === null ? [] : JSON.parse(raw).actions;
    const next = JSON.stringify({ version: 1, userId: value.userId, actions: [action, ...prior] });
    return {
      action,
      save: () => redis(["EVAL", LEGACY_WRITE, 1, recordsKey, destination,
        raw ?? "", next, pointer, value.userId, "create"]),
    };
  }
  async function transport(url: unknown, init?: RequestInit) {
    expect(url).toBe(config.url);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    const args = JSON.parse(String(init?.body)) as Array<string | number>;
    try { return Response.json({ result: await redis(args) }); }
    catch { return Response.json({ error: "Redis command failed" }); }
  }
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-moderation-redis-test-"));
    const socket = join(directory, "redis.sock");
    let listenArgs = ["--port", "0", "--unixsocket", socket];
    connectionArgs = ["-s", socket];
    if (process.env.JFP_TEST_REDIS_TRANSPORT === "tcp") {
      const probe = createServer();
      await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", () => resolve()); });
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("No loopback port allocated");
      const port = String(address.port);
      await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      listenArgs = ["--bind", "127.0.0.1", "--port", port];
      connectionArgs = ["-h", "127.0.0.1", "-p", port];
    }
    server = spawn(redisServerPath!, [...listenArgs, "--save", "", "--appendonly", "no", "--dir", directory], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Redis did not become ready: " + output)), 5000);
      server.once("error", error => { clearTimeout(timer); reject(error); });
      server.once("exit", code => { clearTimeout(timer); reject(new Error("Redis exited: " + code + ": " + output)); });
      server.stderr?.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8000); });
      server.stdout?.on("data", (data: Buffer) => {
        output = (output + data.toString()).slice(-8000);
        if (data.toString().includes("Ready to accept connections")) { clearTimeout(timer); resolve(); }
      });
    });
  });
  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise<void>(resolve => server.once("exit", () => resolve()));
      server.kill("SIGTERM");
      await exited;
    }
  });
  beforeEach(async () => {
    clearMemory();
    await redis(["FLUSHDB"]);
    vi.stubGlobal("fetch", transport);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("retains bans and reversals across worker replacement without touching another identity", async () => {
    const first = createModerationRepository(config);
    const ban = await first.create(submission);
    const other = await first.create({ ...submission, userId: "other-visitor" });
    clearMemory();
    const second = createModerationRepository(config);
    expect((await second.state(visitor)).status.status).toBe("banned");
    expect(await second.get(ban.id)).toEqual(ban);
    await second.reverse({ actionId: ban.id, reversedBy: "admin", reason: "Appeal accepted" });
    expect((await first.state(visitor)).status.status).toBe("active");
    expect(await first.get(other.id)).toEqual(other);
  });

  it("does not lose concurrent actions or undo an unrelated restriction during reversal", async () => {
    const first = createModerationRepository(config);
    const second = createModerationRepository(config);
    const actions = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      (index % 2 ? first : second).create({ ...submission, details: "Action " + index })
    ));
    expect(new Set((await first.state(visitor)).actions.map(action => action.id))).toEqual(new Set(actions.map(action => action.id)));
    await Promise.all([
      first.reverse({ actionId: actions[0].id, reversedBy: "admin", reason: "Reviewed action" }),
      second.create({ ...submission, actionType: "indefinite_suspension" }),
    ]);
    const state = await second.state(visitor);
    expect(state.actions).toHaveLength(9);
    expect(state.actions.find(action => action.id === actions[0].id)?.reversedBy).toBe("admin");
    expect(state.status.status).toBe("banned");
  });

  it("keeps the first reversal actor and reason during repeated concurrent requests", async () => {
    const repository = createModerationRepository(config);
    const ban = await repository.create(submission);
    const results = await Promise.all([
      repository.reverse({ actionId: ban.id, reversedBy: "admin-one", reason: "One" }),
      createModerationRepository(config).reverse({ actionId: ban.id, reversedBy: "admin-two", reason: "Two" }),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(await repository.get(ban.id)).toEqual(results[0]);
  });

  it("preserves restrictions when legacy full-string and fingerprint CAS workers interleave", async () => {
    const repository = createModerationRepository(config);
    const staleLegacy = await legacyCreation({ ...submission, details: "Stale legacy attempt" });
    const first = await repository.create({ ...submission, details: "New worker" });
    expect(await staleLegacy.save()).toBe(0);
    const refreshedLegacy = await legacyCreation({ ...submission, details: "Legacy worker retry" });
    expect(await refreshedLegacy.save()).toBe(1);

    let insertedLegacyId: string | null = null;
    const outcomes: unknown[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body)) as Array<string | number>;
      if (args[0] === "EVAL" && insertedLegacyId === null) {
        const legacy = await legacyCreation({ ...submission, details: "Legacy writer during new CAS" });
        expect(await legacy.save()).toBe(1);
        insertedLegacyId = legacy.action.id;
      }
      const response = await transport(url, init);
      if (args[0] === "EVAL") outcomes.push((await response.clone().json()).result);
      return response;
    });
    const contended = await repository.create({ ...submission, details: "New worker retry" });
    expect(outcomes).toEqual([0, 1]);
    const state = await repository.state(visitor);
    expect(new Set(state.actions.map(action => action.id))).toEqual(new Set([
      first.id, refreshedLegacy.action.id, insertedLegacyId, contended.id,
    ]));
    expect(state.actions).toHaveLength(4);
    expect(state.status.status).toBe("banned");
  });

  it("does not replay committed writes after lost acknowledgments and safely retries a reversal", async () => {
    const repository = createModerationRepository(config);
    let loseAcknowledgment = true;
    let writes = 0;
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body)) as Array<string | number>;
      const response = await transport(url, init);
      if (args[0] === "EVAL") {
        writes++;
        if (loseAcknowledgment) {
          loseAcknowledgment = false;
          expect((await response.clone().json()).result).toBe(1);
          throw new TypeError("Connection lost after Redis committed the write");
        }
      }
      return response;
    });
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(writes).toBe(1);
    const state = await repository.state(visitor);
    expect(state.actions).toHaveLength(1);
    expect(state.status.status).toBe("banned");
    const actionId = state.actions[0].id;

    loseAcknowledgment = true;
    writes = 0;
    await expect(repository.reverse({
      actionId, reversedBy: "original-reviewer", reason: "Approved appeal",
    })).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(writes).toBe(1);
    const committed = await repository.get(actionId);
    expect(committed).toMatchObject({
      reversedAt: expect.any(String), reversedBy: "original-reviewer", reversalReason: "Approved appeal",
    });
    expect(await repository.reverse({
      actionId, reversedBy: "retrying-reviewer", reason: "Must not replace the original decision",
    })).toEqual(committed);
    expect(writes).toBe(1);
    expect((await repository.state(visitor)).status.status).toBe("active");
  });

  it("rejects corrupt histories instead of silently granting active status or overwriting evidence", async () => {
    await redis(["HSET", recordsKey, userField, "corrupt"]);
    const repository = createModerationRepository(config);
    await expect(repository.state(visitor)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    await expect(repository.create(submission)).rejects.toBeInstanceOf(ModerationStoreUnavailableError);
    expect(await redis(["HGET", recordsKey, userField])).toBe("corrupt");
  });
});

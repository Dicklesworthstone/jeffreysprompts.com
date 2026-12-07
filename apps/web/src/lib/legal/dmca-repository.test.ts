/** @vitest-environment node */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDmcaRepository, DmcaCapacityError, DmcaConflictError, DmcaInputError, DmcaStoreUnavailableError,
} from "./dmca-repository";

const config = { url: "https://dmca-redis.test", token: "dmca-test-token" };
const key = "jfp:{dmca:v1}:requests";
const notice = {
  claimantName: "Original Claimant", claimantEmail: "claimant@example.com", claimantAddress: "123 Main Street",
  copyrightedWorkDescription: "My original article about prompt engineering.",
  infringingContentUrl: "https://jeffreysprompts.com/prompts/example",
  signature: "Original Claimant", signatureDate: "2026-01-01T00:00:00.000Z",
};
function counter(requestId: string, statement = "I have permission to publish this work.") {
  return { requestId, name: "Respondent", email: "respondent@example.com", address: "456 Other Street",
    signature: "Respondent", statement };
}
function clearMemory() {
  const root = globalThis as unknown as Record<string, unknown>;
  delete root.__jfp_dmca_repository__;
  delete root.__jfp_dmca_store__;
}
function memoryFields(): Map<string, string> {
  return (globalThis as unknown as { __jfp_dmca_repository__: Map<string, string> }).__jfp_dmca_repository__;
}

describe("durable DMCA repository", () => {
  beforeEach(() => {
    clearMemory();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("shares development records across callers without exposing mutable stored evidence", async () => {
    const first = await createDmcaRepository({}).create({ ...notice, claimantEmail: "  Claimant@Example.COM  " });
    expect(first.claimantEmail).toBe("claimant@example.com");
    const replacement = createDmcaRepository({});
    expect(await replacement.get(first.id)).toEqual(first);
    first.claimantAddress = "A caller tried to modify the evidence.";
    expect((await replacement.get(first.id))?.claimantAddress).toBe(notice.claimantAddress);
  });

  it("returns complete filtered totals and stable pages beyond the old 100-notice ceiling", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const repository = createDmcaRepository({});
    for (let index = 0; index < 123; index++) await repository.create({ ...notice,
      claimantName: index < 111 ? "Searchable Claimant" : "Another Claimant" });
    const first = await repository.query({ search: "SEARCHABLE", limit: 50, page: 1 });
    const second = await repository.query({ search: "searchable", limit: 50, page: 2 });
    const last = await repository.query({ search: "searchable", limit: 50, page: 3 });
    expect(last.pagination).toEqual({ page: 3, limit: 50, total: 111, totalPages: 3 });
    expect(last.requests).toHaveLength(11);
    expect(new Set([...first.requests, ...second.requests, ...last.requests].map(value => value.id)).size).toBe(111);
    expect(first.stats.pending).toBe(123);
    expect((await repository.query({ page: 9 })).requests).toEqual([]);
  });

  it("preserves the first counter notice and refuses a review based on an older snapshot", async () => {
    const repository = createDmcaRepository({});
    const original = await repository.create({ ...notice, contentOwnerId: "owner-one" });
    const response = await repository.submitCounterNotice(counter(original.id));
    await expect(repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt,
      status: "removed", reviewNotes: "Read before the response arrived." })).rejects.toBeInstanceOf(DmcaConflictError);
    await expect(repository.submitCounterNotice(counter(original.id, "Replacement evidence"))).rejects.toBeInstanceOf(DmcaConflictError);
    expect(await repository.get(original.id)).toEqual(response);
    expect(await repository.getActiveStrikeCount("owner-one")).toBe(0);
    const reviewed = await repository.review({ requestId: original.id, expectedUpdatedAt: response!.updatedAt,
      status: "removed", resolvedBy: "reviewer", reviewNotes: "Reviewed the response." });
    expect(reviewed?.counterNoticeContent).toBe(response?.counterNoticeContent);
    expect(await repository.getActiveStrikeCount("owner-one")).toBe(1);
  });

  it("advances review leases inside the same millisecond and issues only one strike", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const repository = createDmcaRepository({});
    const original = await repository.create({ ...notice, contentOwnerId: "owner-one" });
    const first = await repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" });
    const second = await repository.review({ requestId: original.id, expectedUpdatedAt: first!.updatedAt, status: "removed" });
    expect(Date.parse(first!.updatedAt)).toBe(Date.parse(original.updatedAt) + 1);
    expect(Date.parse(second!.updatedAt)).toBe(Date.parse(first!.updatedAt) + 1);
    expect(first?.strikeId).toBe(second?.strikeId);
    expect(await repository.getActiveStrikeCount("owner-one")).toBe(1);
  });

  it.each(["restored", "dismissed"] as const)("preserves the existing counter-notice refusal after %s", async status => {
    const repository = createDmcaRepository({});
    const original = await repository.create(notice);
    await repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status });
    await expect(repository.submitCounterNotice(counter(original.id))).rejects.toBeInstanceOf(DmcaConflictError);
  });

  it("serializes competing counter submissions without replacing the successful evidence", async () => {
    const repository = createDmcaRepository({});
    const original = await repository.create(notice);
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
      createDmcaRepository({}).submitCounterNotice(counter(original.id, "Response number " + index))));
    const accepted = results.filter(value => value.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    expect(results.filter(value => value.status === "rejected")).toHaveLength(5);
    expect(await repository.get(original.id)).toEqual(accepted[0].status === "fulfilled" ? accepted[0].value : null);
  });

  it.each([
    { name: "x".repeat(141) }, { email: "x".repeat(250) + "@example.com" },
    { address: "x".repeat(301) }, { statement: "x".repeat(2001) }, { signature: "x".repeat(141) },
    { requestId: "x".repeat(201) }, { signatureDate: "not-a-date" },
  ])("bounds every counter-notice field before writing: %j", async invalid => {
    const repository = createDmcaRepository({});
    const original = await repository.create(notice);
    await expect(repository.submitCounterNotice({ ...counter(original.id), ...invalid })).rejects.toBeInstanceOf(DmcaInputError);
    expect(await repository.get(original.id)).toEqual(original);
  });

  it("fails closed in production rather than using previously created development records", async () => {
    const original = await createDmcaRepository({}).create(notice);
    vi.stubEnv("NODE_ENV", "production");
    const repository = createDmcaRepository({});
    await expect(repository.create(notice)).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    await expect(repository.get(original.id)).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    await expect(repository.query()).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    await expect(repository.submitCounterNotice(counter(original.id))).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    await expect(repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" })).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    await expect(repository.getActiveStrikeCount("owner")).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
  });

  it.each([{ url: config.url }, { token: config.token }, { url: "", token: "" }, { url: "http://unsafe.test", token: "token" }])(
    "rejects incomplete or unsafe Redis settings without a memory fallback: %j", async settings => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(createDmcaRepository(settings).query()).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("refuses capacity overflow without discarding accepted notices", async () => {
    const repository = createDmcaRepository({});
    const original = await repository.create({ ...notice, claimantName: "A", copyrightedWorkDescription: "B" });
    const fields = memoryFields();
    const index = JSON.parse(fields.get("index")!);
    const template = index.entries[0];
    for (let offset = 1; offset < 10000; offset++) {
      const id = crypto.randomUUID();
      index.entries.push({ ...template, id });
      fields.set("request:" + id, JSON.stringify({ ...original, id }));
    }
    fields.set("index", JSON.stringify(index));
    const before = fields.get("index");
    await expect(repository.create(notice)).rejects.toBeInstanceOf(DmcaCapacityError);
    expect(fields.get("index")).toBe(before);
    expect(fields.size).toBe(10001);
    expect(await repository.get(original.id)).toEqual(original);
  });
});

// Run the production CAS scripts in a dedicated Redis server. Only the REST
// transport is adapted, including writes whose acknowledgments are lost.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);
describe.skipIf(!redisServerPath || !redisCliPath)("DMCA persistence with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];
  let fault: "before_write" | "after_write" | "record_lease" | null = null;
  let writes = 0;
  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [...connectionArgs, "-2", "--json", ...args.map(String)], {
      timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }
  async function transport(url: unknown, init?: RequestInit) {
    expect(url).toBe(config.url);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    expect(init?.cache).toBe("no-store");
    const args = JSON.parse(String(init?.body)) as Array<string | number>;
    const writing = args[0] === "EVAL" && String(args[1]).includes("redis.call('HSET'");
    if (writing) {
      writes++;
      expect(String(args[4])).toMatch(/^$|^[a-f0-9]{40}$/);
      expect(Buffer.byteLength(String(init?.body), "utf8")).toBeLessThan(8 * 1024 * 1024);
      if (fault === "before_write") { fault = null; return new Response("Unavailable", { status: 503 }); }
      if (fault === "record_lease") {
        fault = null;
        await redis(["HSET", key, String(args[7]), "corrupt record changed outside its index"]);
      }
    }
    const result = await redis(args);
    if (writing && fault === "after_write") { fault = null; return new Response("Acknowledgment lost", { status: 503 }); }
    return Response.json({ result });
  }
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-dmca-redis-test-"));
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
        if (output.includes("Ready to accept connections")) { clearTimeout(timer); resolve(); }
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
    fault = null; writes = 0;
    vi.stubGlobal("fetch", transport);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("persists notices, review decisions, counter evidence and strikes after workers are replaced", async () => {
    const original = await createDmcaRepository(config).create({ ...notice, contentOwnerId: "owner" });
    clearMemory();
    const second = createDmcaRepository(config);
    expect(await second.get(original.id)).toEqual(original);
    const removed = await second.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt,
      status: "removed", resolvedBy: "reviewer", reviewNotes: "Reviewed the original notice." });
    clearMemory();
    const third = createDmcaRepository(config);
    expect(await third.getActiveStrikeCount("owner")).toBe(1);
    const response = await third.submitCounterNotice(counter(original.id));
    expect(response?.strikeId).toBe(removed?.strikeId);
    clearMemory();
    const fourth = createDmcaRepository(config);
    expect(await fourth.get(original.id)).toEqual(response);
    expect((await fourth.query({ status: "counter_pending", search: "PROMPT ENGINEERING" })).requests).toEqual([response]);
    const restored = await fourth.review({ requestId: original.id, expectedUpdatedAt: response!.updatedAt,
      status: "restored", resolvedBy: "reviewer-two", reviewNotes: "Reviewed the counter notice." });
    expect(restored?.counterNoticeContent).toBe(response?.counterNoticeContent);
    expect(await createDmcaRepository(config).getActiveStrikeCount("owner")).toBe(1);
  });

  it("keeps every unrelated notice when independent workers create concurrently", async () => {
    const records = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      createDmcaRepository(config).create({ ...notice, claimantName: "Claimant " + index })));
    const result = await createDmcaRepository(config).query();
    expect(result.pagination.total).toBe(8);
    expect(new Set(result.requests.map(value => value.id))).toEqual(new Set(records.map(value => value.id)));
  });

  it("allows exactly one concurrent review lease and commits its strike once", async () => {
    const original = await createDmcaRepository(config).create({ ...notice, contentOwnerId: "owner" });
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
      createDmcaRepository(config).review({ requestId: original.id, expectedUpdatedAt: original.updatedAt,
        status: "removed", resolvedBy: "reviewer-" + index })));
    expect(results.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(value => value.status === "rejected")).toHaveLength(5);
    expect(await createDmcaRepository(config).getActiveStrikeCount("owner")).toBe(1);
    const index = JSON.parse(await redis(["HGET", key, "index"]) as string);
    expect(index.strikes).toHaveLength(1);
  });

  it("preserves the first counter notice when counter submissions race", async () => {
    const repository = createDmcaRepository(config);
    const original = await repository.create(notice);
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
      createDmcaRepository(config).submitCounterNotice(counter(original.id, "Signed response " + index))));
    const accepted = results.filter(value => value.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    expect(await repository.get(original.id)).toEqual(accepted[0].status === "fulfilled" ? accepted[0].value : null);
  });

  it("never lets a concurrent stale review overwrite incoming counter evidence", async () => {
    const repository = createDmcaRepository(config);
    const original = await repository.create({ ...notice, contentOwnerId: "owner" });
    const [response, review] = await Promise.allSettled([
      createDmcaRepository(config).submitCounterNotice(counter(original.id)),
      repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt,
        status: "removed", reviewNotes: "Review opened before the counter notice." }),
    ]);
    expect(response.status).toBe("fulfilled");
    const saved = await repository.get(original.id);
    expect(saved?.status).toBe("counter_pending");
    expect(saved?.counterNoticeContent).toBe(counter(original.id).statement);
    expect(await repository.getActiveStrikeCount("owner")).toBe(review.status === "fulfilled" ? 1 : 0);
    await expect(repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt,
      status: "dismissed" })).rejects.toBeInstanceOf(DmcaConflictError);
    expect(await repository.get(original.id)).toEqual(saved);
  });

  it("returns a storage failure without inventing a successful notice when a write fails", async () => {
    fault = "before_write";
    await expect(createDmcaRepository(config).create(notice)).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    expect(writes).toBe(1);
    expect((await createDmcaRepository(config).query()).pagination.total).toBe(0);
  });

  it("does not retry an ambiguously accepted submission and makes it available to another worker", async () => {
    fault = "after_write";
    await expect(createDmcaRepository(config).create(notice)).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    expect(writes).toBe(1);
    clearMemory();
    const result = await createDmcaRepository(config).query();
    expect(result.pagination.total).toBe(1);
    expect(result.requests[0]).toMatchObject(notice);
  });

  it("preserves a review and its sole strike when the successful write acknowledgment is lost", async () => {
    const repository = createDmcaRepository(config);
    const original = await repository.create({ ...notice, contentOwnerId: "owner" });
    fault = "after_write";
    await expect(repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" })).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    expect(writes).toBe(2);
    const replacement = createDmcaRepository(config);
    const accepted = await replacement.get(original.id);
    expect(accepted?.status).toBe("removed");
    expect(await replacement.getActiveStrikeCount("owner")).toBe(1);
    await expect(replacement.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" })).rejects.toBeInstanceOf(DmcaConflictError);
    expect(await replacement.get(original.id)).toEqual(accepted);
  });

  it("checks the target record lease before changing the index or issuing a strike", async () => {
    const repository = createDmcaRepository(config);
    const original = await repository.create({ ...notice, contentOwnerId: "owner" });
    const before = await redis(["HGET", key, "index"]);
    fault = "record_lease";
    await expect(repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" })).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
    expect(await redis(["HGET", key, "index"])).toEqual(before);
    expect(JSON.parse(before as string).strikes).toEqual([]);
  });

  it.each(["empty_index", "orphan", "missing_record", "wrong_owner", "invalid_counter"] as const)(
    "fails closed without overwriting corrupt evidence: %s", async corruption => {
      const repository = createDmcaRepository(config);
      const original = await repository.create({ ...notice, contentOwnerId: "owner" });
      const removed = await repository.review({ requestId: original.id, expectedUpdatedAt: original.updatedAt, status: "removed" });
      if (corruption === "empty_index") await redis(["HSET", key, "index", ""]);
      if (corruption === "orphan") await redis(["HDEL", key, "index"]);
      if (corruption === "missing_record") await redis(["HDEL", key, "request:" + original.id]);
      if (corruption === "wrong_owner") {
        const index = JSON.parse(await redis(["HGET", key, "index"]) as string);
        index.strikes[0].userId = "another-owner";
        await redis(["HSET", key, "index", JSON.stringify(index)]);
      }
      if (corruption === "invalid_counter") await redis(["HSET", key, "request:" + original.id,
        JSON.stringify({ ...removed, counterName: "Unlinked counter evidence" })]);
      const before = await redis(["HGETALL", key]);
      await expect(repository.get(original.id)).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
      await expect(repository.review({ requestId: original.id, expectedUpdatedAt: removed!.updatedAt, status: "restored" })).rejects.toBeInstanceOf(DmcaStoreUnavailableError);
      expect(await redis(["HGETALL", key])).toEqual(before);
    }
  );
});

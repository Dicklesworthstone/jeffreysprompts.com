/** @vitest-environment node */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFeaturedRepository, FeaturedInputError, FeaturedStoreUnavailableError, FeaturedCatalogCapacityError,
  type CreateFeaturedContentInput,
} from "./featured-repository";
import { FeaturedContentConflictError, createFeaturedStore, type FeaturedContent } from "./featured-store";

const config = { url: "https://featured-redis.test", token: "test-featured-token" };
const submission: CreateFeaturedContentInput = {
  resourceType: "prompt", resourceId: "idea-wizard", featureType: "staff_pick",
  featuredBy: "admin", headline: "Start with better ideas", category: "ideation",
};
const catalogKey = "jfp:{featured:v1}:catalog";
function clearMemory() {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_featured_content_store__;
}

describe("featured persistence availability and local development", () => {
  beforeEach(() => { clearMemory(); vi.stubEnv("NODE_ENV", "test"); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it.each([
    { url: config.url }, { token: config.token }, { url: "", token: "" },
    { url: "http://featured-redis.test", token: config.token },
    { url: "https://user:password@featured-redis.test", token: config.token },
  ])("rejects incomplete or unsafe Redis configuration: %j", async settings => {
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    const repository = createFeaturedRepository(settings);
    await expect(repository.create(submission)).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    await expect(repository.query()).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    expect(transport).not.toHaveBeenCalled();
    expect((await createFeaturedRepository({}).query()).pagination.total).toBe(0);
  });

  it("never acknowledges volatile curation in an unconfigured production process", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const repository = createFeaturedRepository({});
    await expect(repository.create(submission)).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    await expect(repository.query()).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    await expect(repository.remove("id")).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
  });

  it.each([
    ["revision", crypto.randomUUID(), "order", "[]", "item:orphan", "{}"],
    ["revision", "invalid", "order", "[]"],
    ["order", "[]"],
    ["revision", crypto.randomUUID(), "order", '["missing"]'],
  ])("rejects incomplete catalog snapshots rather than erasing rows: %j", async (...fields) => {
    const transport = vi.fn().mockResolvedValue(Response.json({ result: fields }));
    vi.stubGlobal("fetch", transport);
    await expect(createFeaturedRepository(config).create(submission)).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("does not replay a write after a lost or malformed acknowledgment", async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ result: [] }))
      .mockResolvedValueOnce(Response.json({ result: "unknown" }));
    vi.stubGlobal("fetch", transport);
    await expect(createFeaturedRepository(config).create(submission)).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("bounds response body reads as well as connection establishment", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream())));
    const pending = expect(createFeaturedRepository(config).query())
      .rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
  });

  it("validates dates and positions before writing, and does not expose mutable storage references", async () => {
    const repository = createFeaturedRepository({});
    await expect(repository.create({ ...submission, startAt: "bad" })).rejects.toBeInstanceOf(FeaturedInputError);
    await expect(repository.create({ ...submission, position: -1 })).rejects.toBeInstanceOf(FeaturedInputError);
    await expect(repository.create({
      ...submission, startAt: "2030-01-02T00:00:00Z", endAt: "2030-01-01T00:00:00Z",
    })).rejects.toBeInstanceOf(FeaturedInputError);
    const item = await repository.create(submission);
    item.headline = "Mutated response";
    expect((await repository.get(item.id))?.headline).toBe(submission.headline);
    expect((await repository.query()).pagination.total).toBe(1);
  });

  it("rejects oversized catalog changes before committing any local state", async () => {
    // Escaped descriptions are valid individual records but expand again when
    // Redis wraps row JSON in a REST response. Exercise that aggregate limit.
    const entries: FeaturedContent[] = Array.from({ length: 900 }, (_, index) => ({
      id: "stored-" + index, resourceType: "prompt", resourceId: "stored-" + index,
      featureType: "staff_pick", featuredBy: "admin", position: index, isActive: true,
      startAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
      description: "\\".repeat(2000),
    }));
    const previous = createFeaturedStore(entries);
    const globalStore = globalThis as unknown as Record<string, unknown>;
    globalStore.__jfp_featured_content_store__ = previous;
    await expect(createFeaturedRepository({}).create(submission)).rejects.toBeInstanceOf(FeaturedCatalogCapacityError);
    expect(globalStore.__jfp_featured_content_store__).toBe(previous);
    expect(previous.items.size).toBe(900);
    expect(Array.from(previous.items.values()).some(item => item.resourceId === submission.resourceId)).toBe(false);
  });

  it("rejects overlapping scheduled duplicates and extensions without partial updates", async () => {
    const repository = createFeaturedRepository({});
    const first = await repository.create({
      ...submission, startAt: "2030-01-01T00:00:00Z", endAt: "2030-01-02T00:00:00Z",
    });
    await expect(repository.create({
      ...submission, startAt: "2030-01-01T12:00:00Z", endAt: "2030-01-02T12:00:00Z",
    })).rejects.toBeInstanceOf(FeaturedContentConflictError);
    await repository.create({
      ...submission, startAt: "2030-01-03T00:00:00Z", endAt: "2030-01-04T00:00:00Z",
    });
    await expect(repository.update({
      id: first.id, headline: "Should not be saved", endAt: "2030-01-03T12:00:00Z",
    })).rejects.toBeInstanceOf(FeaturedContentConflictError);
    expect((await repository.get(first.id))?.headline).toBe(submission.headline);
  });
});

// Run the actual shipped Lua in isolated Redis. Only HTTPS transport is adapted;
// the lease, atomic writes, reads and concurrent workers all use real Redis.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);
describe.skipIf(!redisServerPath || !redisCliPath)("featured content with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];
  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [
      ...connectionArgs, "-2", "--json", ...args.map(String),
    ], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  async function restTransport(url: unknown, init?: RequestInit) {
    expect(url).toBe(config.url);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const args = JSON.parse(String(init?.body)) as Array<string | number>;
    try { return Response.json({ result: await redis(args) }); }
    catch { return Response.json({ error: "Redis command failed" }); }
  }

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-featured-redis-test-"));
    const socket = join(directory, "redis.sock");
    let listenArgs = ["--port", "0", "--unixsocket", socket];
    connectionArgs = ["-s", socket];
    if (process.env.JFP_TEST_REDIS_TRANSPORT === "tcp") {
      const probe = createServer();
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => resolve());
      });
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("No loopback port allocated");
      const port = String(address.port);
      await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      listenArgs = ["--bind", "127.0.0.1", "--port", port];
      connectionArgs = ["-h", "127.0.0.1", "-p", port];
    }
    server = spawn(redisServerPath!, [
      ...listenArgs, "--save", "", "--appendonly", "no", "--dir", directory,
    ], { stdio: ["ignore", "pipe", "pipe"] });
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
    vi.stubGlobal("fetch", restTransport);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("retains schedules, edits, removals and filtered totals across independent workers", async () => {
    const first = createFeaturedRepository(config);
    const item = await first.create(submission);
    const scheduled = await first.create({
      ...submission, resourceId: "future", startAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    clearMemory();
    const second = createFeaturedRepository(config);
    expect(await second.get(item.id)).toEqual(item);
    expect((await second.query()).items.map(entry => entry.id)).toEqual([item.id]);
    expect((await second.query({ includeExpired: true })).pagination.total).toBe(2);
    await second.update({ id: item.id, headline: "Edited elsewhere", position: 2 });
    expect((await first.get(item.id))?.headline).toBe("Edited elsewhere");
    await first.remove(item.id);
    expect((await second.query()).items).toEqual([]);
    const history = await second.query({ includeInactive: true, includeExpired: true });
    expect(history.pagination.total).toBe(2);
    expect(history.stats).toMatchObject({ total: 2, active: 0 });
    expect(history.items.map(entry => entry.id)).toContain(scheduled.id);
  });

  it("preserves simultaneous accepted creations instead of overwriting another worker", async () => {
    const workers = [createFeaturedRepository(config), createFeaturedRepository(config)];
    const items = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      workers[index % 2].create({ ...submission, resourceId: "parallel-" + index })
    ));
    expect(new Set(items.map(item => item.id)).size).toBe(8);
    expect((await createFeaturedRepository(config).query()).pagination.total).toBe(8);
  });

  it("admits exactly one of two concurrent overlapping scheduled submissions", async () => {
    const data = { ...submission, startAt: new Date(Date.now() + 86_400_000).toISOString() };
    const results = await Promise.allSettled([
      createFeaturedRepository(config).create(data),
      createFeaturedRepository(config).create(data),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(FeaturedContentConflictError);
    expect((await createFeaturedRepository(config).query({ includeExpired: true })).pagination.total).toBe(1);
  });

  it("preserves concurrent edits to different fields of the same featured item", async () => {
    const first = createFeaturedRepository(config);
    const second = createFeaturedRepository(config);
    const item = await first.create(submission);
    await Promise.all([
      first.update({ id: item.id, headline: "New headline" }),
      second.update({ id: item.id, description: "New explanation" }),
    ]);
    expect(await first.get(item.id)).toMatchObject({
      headline: "New headline", description: "New explanation",
    });
  });

  it("moves across pagination boundaries within a feature type without disturbing other types", async () => {
    const repository = createFeaturedRepository(config);
    const a = await repository.create({ ...submission, resourceId: "a", position: 10 });
    const b = await repository.create({ ...submission, resourceId: "b", position: 20 });
    const c = await repository.create({ ...submission, resourceId: "c", position: 30 });
    const other = await repository.create({ ...submission, resourceId: "d", featureType: "spotlight", position: 41 });
    const lastPage = await repository.query({ featureType: "staff_pick", page: 2, limit: 2 });
    expect(lastPage.items.map(item => item.id)).toEqual([c.id]);
    await repository.move(c.id, "up");
    const order = (await createFeaturedRepository(config).query({ featureType: "staff_pick" })).items;
    expect(order.map(item => item.id)).toEqual([a.id, c.id, b.id]);
    expect(order.map(item => item.position)).toEqual([0, 1, 2]);
    expect((await repository.get(other.id))?.position).toBe(41);
    await repository.move(a.id, "up");
    expect((await repository.get(a.id))?.position).toBe(0);
  });

  it("rejects corrupt storage without replacing or partially mutating its contents", async () => {
    const repository = createFeaturedRepository(config);
    const item = await repository.create(submission);
    await redis(["HSET", catalogKey, "item:" + item.id, "{}"]);
    const before = await redis(["HGETALL", catalogKey]);
    await expect(repository.update({ id: item.id, headline: "Lost data" })).rejects.toBeInstanceOf(FeaturedStoreUnavailableError);
    expect(await redis(["HGETALL", catalogKey])).toEqual(before);
  });
});

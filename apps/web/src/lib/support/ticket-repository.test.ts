/** @vitest-environment node */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSupportTicketRepository, SupportTicketStoreUnavailableError,
  SupportTicketSearchTooBroadError, MAX_SUPPORT_SEARCH_CANDIDATES,
} from "./ticket-repository";
import type { CreateSupportTicketInput } from "./ticket-store";

const config = { url: "https://support-redis.test", token: "test-support-token" };
const submission: CreateSupportTicketInput = {
  name: "A Developer", email: "developer@example.com", subject: "CLI cannot refresh prompts",
  message: "Refresh fails.\n\nSteps:\n1. Run the CLI\n2. Refresh the catalog",
  category: "technical", priority: "high",
};
function clearMemory() {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_support_ticket_store__;
}

describe("support persistence availability and local development", () => {
  beforeEach(clearMemory);
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it.each([
    { url: config.url }, { token: config.token }, { url: "", token: "" },
    { url: "http://support-redis.test", token: config.token },
    { url: "https://user:password@support-redis.test", token: config.token },
    { url: "https://support-redis.test?token=secret", token: config.token },
  ])("fails closed for incomplete or unsafe Redis configuration: %j", async (settings) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = createSupportTicketRepository(settings);
    await expect(client.create(submission)).rejects.toBeInstanceOf(SupportTicketStoreUnavailableError);
    await expect(client.list()).rejects.toBeInstanceOf(SupportTicketStoreUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await createSupportTicketRepository({}).list()).pagination.total).toBe(0);
  });

  it("does not acknowledge volatile tickets in an unconfigured production process", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(createSupportTicketRepository({}).create(submission)).rejects.toBeInstanceOf(SupportTicketStoreUnavailableError);
  });

  it.each([
    new Response("Unavailable", { status: 503 }),
    new Response("not JSON"),
    Response.json({ error: "Redis command failed" }),
    Response.json({ result: true }),
    Response.json({ result: "{}" }),
  ])("rejects failed or malformed acknowledgments without retrying writes", async response => {
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    await expect(createSupportTicketRepository(config).create(submission)).rejects.toBeInstanceOf(SupportTicketStoreUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds the entire response including a stalled body", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response(new ReadableStream()));
    vi.stubGlobal("fetch", fetchMock);
    const pending = expect(createSupportTicketRepository(config).create(submission))
      .rejects.toBeInstanceOf(SupportTicketStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a complete local edit atomic and rejects stale changes in the same millisecond", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
    const client = createSupportTicketRepository({});
    const original = await client.create({ ...submission, reviewNote: "Needs review" });
    const result = await client.mutate({
      ticketNumber: original.ticketNumber, actor: "support", expectedUpdatedAt: original.updatedAt,
      status: "resolved", reply: "The catalog is fixed.", note: "Regression confirmed.",
    });
    expect(result.outcome).toBe("updated");
    if (result.outcome !== "updated") throw new Error("Expected successful edit");
    expect(result.ticket).toMatchObject({ status: "resolved", updatedAt: "2026-11-30T12:00:00.001Z" });
    expect(result.ticket.messages).toHaveLength(2);
    expect(result.ticket.notes.map(note => note.body)).toEqual(["Needs review", "Regression confirmed."]);
    expect(await client.mutate({
      ticketNumber: original.ticketNumber, actor: "support", expectedUpdatedAt: original.updatedAt,
      status: "closed", reply: "Stale reply",
    })).toEqual({ outcome: "conflict" });
    expect(await client.get(original.ticketNumber)).toEqual(result.ticket);
    expect(await client.list()).toMatchObject({ stats: { resolved: 1 }, pagination: { total: 1 } });
    expect((await client.list()).tickets[0]).not.toHaveProperty("accessToken");
    expect((await client.list()).tickets[0]).not.toHaveProperty("notes");
  });

  it("protects customer replies with the capability token and the current closed state", async () => {
    const client = createSupportTicketRepository({});
    const original = await client.create(submission);
    expect(await client.mutate({
      ticketNumber: original.ticketNumber, actor: "user", accessToken: "wrong", reply: "Unauthorized",
    })).toEqual({ outcome: "not_found" });
    await client.mutate({ ticketNumber: original.ticketNumber, actor: "support", status: "closed" });
    expect(await client.mutate({
      ticketNumber: original.ticketNumber, actor: "user", accessToken: original.accessToken, reply: "Too late",
    })).toEqual({ outcome: "closed" });
    expect((await client.get(original.ticketNumber))?.messages).toHaveLength(1);
  });
});

// Execute the shipped Lua in an isolated Redis process. Only the REST transport
// is adapted; concurrent mutations and index maintenance use actual Redis.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);
describe.skipIf(!redisServerPath || !redisCliPath)("support tickets with real Redis", () => {
  let server: ChildProcess;
  let connectionArgs: string[];
  const allKey = "jfp:{support:v1}:index:all:all:all";
  const keyFor = (number: string) => "jfp:{support:v1}:ticket:" + number;
  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [
      ...connectionArgs, "--json", ...args.map(String),
    ], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  const restTransport = async (url: unknown, init?: RequestInit) => {
    expect(url).toBe(config.url);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + config.token);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const args = JSON.parse(String(init?.body)) as Array<string | number>;
    if (args[0] === "EVAL") {
      const keys = args.slice(3, 3 + Number(args[2]));
      expect(keys.every(key => String(key).includes("{support:v1}"))).toBe(true);
    }
    try { return Response.json({ result: await redis(args) }); }
    catch { return Response.json({ error: "Redis command failed" }); }
  };

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-support-redis-test-"));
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
      server.once("exit", code => { clearTimeout(timer); reject(new Error("Redis exited: " + code)); });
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
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("retains accepted requests and original review notes across independent workers", async () => {
    const first = createSupportTicketRepository(config);
    const ticket = await first.create({ ...submission, status: "pending", reviewNote: "Manual review required" });
    clearMemory();
    const second = createSupportTicketRepository(config);
    expect(await second.get(ticket.ticketNumber.toLowerCase())).toEqual(ticket);
    expect(ticket.message).toContain("\n\nSteps:\n");
    const queue = await second.list({ category: "technical", priority: "high", status: "pending" });
    expect(queue.pagination.total).toBe(1);
    expect(queue.stats.pending).toBe(1);
    expect(queue.tickets[0]).not.toHaveProperty("accessToken");
    expect(queue.tickets[0]).not.toHaveProperty("message");
    expect(queue.tickets[0]).not.toHaveProperty("notes");
  });

  it("preserves every concurrent customer reply without overwriting earlier messages", async () => {
    const clients = [createSupportTicketRepository(config), createSupportTicketRepository(config)];
    const ticket = await clients[0].create(submission);
    const results = await Promise.all(Array.from({ length: 24 }, (_, index) => clients[index % 2].mutate({
      ticketNumber: ticket.ticketNumber, actor: "user", accessToken: ticket.accessToken, reply: "Reply " + index,
    })));
    expect(results.every(result => result.outcome === "updated")).toBe(true);
    const stored = await clients[1].get(ticket.ticketNumber);
    expect(stored?.messages).toHaveLength(25);
    expect(new Set(stored?.messages.slice(1).map(message => message.body)).size).toBe(24);
    expect(await redis(["ZCARD", allKey])).toBe(1);
    expect((await clients[0].list({ status: "open" })).pagination.total).toBe(1);
  });

  it("commits reply, note, explicit status, ordering and all filtered queue indexes together", async () => {
    const client = createSupportTicketRepository(config);
    const ticket = await client.create(submission);
    await client.create({ ...submission, email: "other@example.com", category: "billing", priority: "low" });
    const result = await client.mutate({
      ticketNumber: ticket.ticketNumber, actor: "support", expectedUpdatedAt: ticket.updatedAt,
      reply: "Fixed in the next release.\nPlease try again.", note: "Customer confirmed", status: "resolved",
    });
    expect(result.outcome).toBe("updated");
    const resolved = await client.list({ status: "resolved", category: "technical", priority: "high" });
    expect(resolved.pagination.total).toBe(1);
    expect(resolved.tickets[0].ticketNumber).toBe(ticket.ticketNumber);
    expect((await client.list({ status: "open", category: "technical" })).pagination.total).toBe(0);
    const search = await client.list({ search: "DEVELOPER@EXAMPLE.COM" });
    expect(search.pagination.total).toBe(1);
    expect(search.stats).toEqual({ open: 0, pending: 0, resolved: 1, closed: 0 });
    const firstPage = await client.list({ limit: 1 });
    const secondPage = await client.list({ limit: 1, page: 2 });
    expect(firstPage.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(firstPage.tickets[0].ticketNumber).toBe(ticket.ticketNumber);
    expect(secondPage.tickets[0].ticketNumber).not.toBe(ticket.ticketNumber);
  });

  it("allows only one administrator to act on a displayed version", async () => {
    const client = createSupportTicketRepository(config);
    const ticket = await client.create(submission);
    const outcomes = await Promise.all(["One", "Two"].map(reply => client.mutate({
      ticketNumber: ticket.ticketNumber, actor: "support", expectedUpdatedAt: ticket.updatedAt, reply, note: reply,
    })));
    expect(outcomes.map(result => result.outcome).sort()).toEqual(["conflict", "updated"]);
    const stored = await client.get(ticket.ticketNumber);
    expect(stored?.messages).toHaveLength(2);
    expect(stored?.notes).toHaveLength(1);
  });

  it("rechecks closed status after a user reply was authorized on an earlier snapshot", async () => {
    const client = createSupportTicketRepository(config);
    const ticket = await client.create(submission);
    let release!: () => void;
    let paused!: () => void;
    const ready = new Promise<void>(resolve => { paused = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      const args = JSON.parse(String(init?.body)) as Array<string | number>;
      if (args[0] === "EVAL") {
        const input = JSON.parse(String(args[3 + Number(args[2])])) as { actor?: string };
        if (input.actor === "user") { paused(); await gate; }
      }
      return restTransport(url, init);
    });
    const pending = client.mutate({
      ticketNumber: ticket.ticketNumber, actor: "user", accessToken: ticket.accessToken, reply: "Late response",
    });
    await ready;
    expect((await client.mutate({
      ticketNumber: ticket.ticketNumber, actor: "support", expectedUpdatedAt: ticket.updatedAt, status: "closed",
    })).outcome).toBe("updated");
    release();
    expect(await pending).toEqual({ outcome: "closed" });
    expect((await client.get(ticket.ticketNumber))?.messages).toHaveLength(1);
  });

  it("rejects stale versions even when every edit occurs in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
    const client = createSupportTicketRepository(config);
    const ticket = await client.create(submission);
    const first = await client.mutate({ ticketNumber: ticket.ticketNumber, actor: "support", expectedUpdatedAt: ticket.updatedAt, note: "First note" });
    expect(first.outcome).toBe("updated");
    if (first.outcome !== "updated") throw new Error("Expected successful edit");
    expect(first.ticket.updatedAt).toBe("2027-01-01T00:00:00.000Z");
    expect(await client.mutate({
      ticketNumber: ticket.ticketNumber, actor: "support", expectedUpdatedAt: ticket.updatedAt, status: "closed",
    })).toEqual({ outcome: "conflict" });
  });

  it("preflights index corruption before altering the ticket or any other indexes", async () => {
    const client = createSupportTicketRepository(config);
    const ticket = await client.create(submission);
    const raw = await redis(["HGET", keyFor(ticket.ticketNumber), "ticket"]);
    await redis(["SET", "jfp:{support:v1}:index:pending:all:all", "wrong type"]);
    await expect(client.mutate({
      ticketNumber: ticket.ticketNumber, actor: "support", expectedUpdatedAt: ticket.updatedAt,
      reply: "Must not commit", note: "Must not commit", status: "pending",
    })).rejects.toBeInstanceOf(SupportTicketStoreUnavailableError);
    expect(await redis(["HGET", keyFor(ticket.ticketNumber), "ticket"])).toBe(raw);
    expect(await redis(["ZCARD", "jfp:{support:v1}:index:open:all:all"])).toBe(1);
  });

  it("refuses an overbroad substring scan instead of returning incomplete totals", async () => {
    const entries: Array<string | number> = [];
    for (let index = 0; index <= MAX_SUPPORT_SEARCH_CANDIDATES; index++) {
      entries.push(index, keyFor("SUP-SEARCH-" + index));
    }
    await redis(["ZADD", allKey, ...entries]);
    await expect(createSupportTicketRepository(config).list({ search: "developer" }))
      .rejects.toBeInstanceOf(SupportTicketSearchTooBroadError);
  });
});

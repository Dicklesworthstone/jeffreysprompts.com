/** @vitest-environment node */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoadmapRepository, RoadmapUnavailableError } from "./roadmap-repository";

const config = { url: "https://roadmap.example.test", token: "test-token" };
const submission = { title: "Saved searches", description: "Save a search and reopen it from any device.", submittedBy: "author", clientFingerprint: "phone" };

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("rejects production writes without shared storage and reads during outages", async () => {
  vi.stubEnv("NODE_ENV", "production");
  const published = createRoadmapRepository({});
  expect((await published.all()).length).toBeGreaterThan(0);
  expect(await published.detail("feat-002", "author")).toMatchObject({ hasVoted: false, feature: { id: "feat-002" }, comments: [{ isOfficial: true }] });
  await expect(published.submit(submission)).rejects.toBeInstanceOf(RoadmapUnavailableError);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "unavailable" })));
  await expect(createRoadmapRepository(config).detail("feat-001", null)).rejects.toBeInstanceOf(RoadmapUnavailableError);
});

it("releases only the original fingerprint when a local voter changes networks", async () => {
  const local = createRoadmapRepository({});
  const feature = await local.submit(submission);
  await local.vote(feature.id, "other", "office");
  await local.unvote(feature.id, "author");
  expect(await local.vote(feature.id, "fresh", "phone")).toMatchObject({ success: true });
  expect(await local.vote(feature.id, "new-cookie", "office")).toMatchObject({ success: false });
});

const redisServer = process.env.JFP_TEST_REDIS_SERVER;
const redisCli = process.env.JFP_TEST_REDIS_CLI;
const run = promisify(execFile);
describe.skipIf(!redisServer || !redisCli)("roadmap with real Redis", () => {
  let server: ReturnType<typeof spawn>;
  let directory: string;
  let connection: string[];

  async function command(args: Array<string | number>) {
    const { stdout } = await run(redisCli!, [...connection, "-2", "--json", ...args.map(String)]);
    return JSON.parse(stdout);
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "jfp-roadmap-test-"));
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
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await command(["FLUSHDB"]);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const args: Array<string | number> = JSON.parse(String(init.body));
      try {
        return Response.json({ result: await command(args) });
      } catch {
        return Response.json({ error: "Redis command failed" });
      }
    });
  });

  it("shares requests, submitter votes, comments, and staff edits across independent clients", async () => {
    const writer = createRoadmapRepository(config);
    const reader = createRoadmapRepository(config);
    const feature = await writer.submit(submission);
    expect(await reader.detail(feature.id, "author")).toMatchObject({ hasVoted: true, feature: { voteCount: 1 } });
    expect(await reader.vote(feature.id, "fresh-cookie", "phone")).toMatchObject({ success: false });
    await Promise.all([
      writer.status(feature.id, "planned", { plannedQuarter: "Q2", statusNote: "Scheduled" }),
      reader.comment({ featureId: feature.id, userId: "reader", userName: "Guest", content: "Please include tags." }),
      writer.vote(feature.id, "reader", "work"),
    ]);
    const detail = await createRoadmapRepository(config).detail(feature.id, "reader");
    expect(detail).toMatchObject({ hasVoted: true, feature: { status: "planned", statusNote: "Scheduled",
      plannedQuarter: "Q2", voteCount: 2, commentCount: 1 }, comments: [{ content: "Please include tags.", isOfficial: false }] });
    expect((await reader.all()).find(row => row.id === feature.id)).toEqual(detail!.feature);
    expect(await reader.unvote(feature.id, "unknown")).toMatchObject({ success: false });
    expect(await writer.unvote(feature.id, "author")).toMatchObject({ success: true });
    expect(await reader.vote(feature.id, "new", "phone")).toMatchObject({ success: true });
    expect(await reader.vote(feature.id, "other", "work")).toMatchObject({ success: false });
  });

  it("materializes seeds once and serializes competing owner and fingerprint votes", async () => {
    const clients = [createRoadmapRepository(config), createRoadmapRepository(config)];
    const seed = await clients[0].get("feat-002");
    const attempts = await Promise.all(Array.from({ length: 8 }, (_, i) => clients[i % 2].vote("feat-002", "owner-" + i, "shared")));
    expect(attempts.filter(vote => vote.success)).toHaveLength(1);
    const shipped = await clients[1].status("feat-002", "shipped");
    expect((await clients[0].status("feat-002", "shipped"))?.shippedAt).toBe(shipped?.shippedAt);
    expect((await clients[0].status("feat-002", "planned"))?.shippedAt).toBeUndefined();
    const detail = await clients[0].detail("feat-002", null);
    expect(detail?.feature.voteCount).toBe(seed!.voteCount + 1);
    expect(detail?.comments[0].isOfficial).toBe(true);
    expect((await clients[1].all()).filter(row => row.id === "feat-002")).toHaveLength(1);
    expect(await clients[1].detail("unknown", null)).toBeNull();
  });
});

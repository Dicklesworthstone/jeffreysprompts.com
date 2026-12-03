import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createShareLink,
  getShareLinkByCode,
  listShareLinks,
  revokeShareLink,
  recordShareLinkView,
  hashPassword,
  verifyPassword,
  updateShareLinkSettings,
  createShareLinkStore,
  ShareLinkStoreUnavailableError,
} from "./share-link-store";

const PASSWORD_1 = "pw1";
const PASSWORD_2 = "pw2";

function workflowDefinition() {
  return {
    id: "review-loop", title: "Team review loop", description: "Plan, document, revisit.",
    steps: [
      { id: "first", promptId: "idea-wizard", note: "Keep this plan." },
      { id: "document", promptId: "readme-reviser", note: "Write the résumé of decisions.\nPreserve this handoff." },
      { id: "revisit", promptId: "idea-wizard", note: "Revisit the original plan." },
    ],
    whenToUse: [] as string[],
  };
}

function clearStore() {
  const globalStore = globalThis as unknown as Record<string, unknown>;
  globalStore["__jfp_share_link_store__"] = undefined;
}

describe("share-link-store", () => {
  beforeEach(() => {
    clearStore();
  });

  describe("createShareLink", () => {
    it("creates a share link with a unique code", async () => {
      const link = await createShareLink({
        contentType: "prompt",
        contentId: "test-prompt-1",
      });

      expect(link.id).toBeDefined();
      expect(link.linkCode).toBeDefined();
      expect(link.linkCode.length).toBe(12);
      expect(link.isActive).toBe(true);
      expect(link.viewCount).toBe(0);
    });

    it("stores password hash when password is provided", async () => {
      const link = await createShareLink({
        contentType: "prompt",
        contentId: "test-prompt-1",
        password: PASSWORD_1,
      });

      expect(link.passwordHash).not.toBeNull();
      expect(link.passwordHash).toContain(":"); // salt:hash format
    });

    it("sets no password hash when password is omitted", async () => {
      const link = await createShareLink({
        contentType: "prompt",
        contentId: "test-prompt-1",
      });

      expect(link.passwordHash).toBeNull();
    });

    it("generates different codes for each link", async () => {
      const link1 = await createShareLink({ contentType: "prompt", contentId: "p1" });
      const link2 = await createShareLink({ contentType: "prompt", contentId: "p2" });

      expect(link1.linkCode).not.toBe(link2.linkCode);
    });

    it("freezes collection membership without sharing mutable arrays with callers", async () => {
      const collection = { title: "My toolkit", promptIds: ["idea-wizard", "readme-reviser"] };
      const link = await createShareLink({
        userId: "owner", contentType: "collection", contentId: "collection-1", collection,
      });
      collection.promptIds.reverse();
      link.collection!.title = "Changed by caller";
      const read = await getShareLinkByCode(link.linkCode);
      expect(read?.collection).toEqual({ title: "My toolkit", promptIds: ["idea-wizard", "readme-reviser"] });
      read!.collection!.promptIds.pop();
      const listed = await listShareLinks({ userId: "owner" });
      listed[0].collection!.promptIds.reverse();
      const updated = await updateShareLinkSettings({ code: link.linkCode, userId: "owner", password: PASSWORD_1 });
      updated!.collection!.promptIds.pop();
      expect((await getShareLinkByCode(link.linkCode))?.collection).toEqual({
        title: "My toolkit", promptIds: ["idea-wizard", "readme-reviser"],
      });
    });

    it("requires a bounded collection definition before storing the link", async () => {
      await expect(createShareLink({ contentType: "collection", contentId: "collection-1" })).rejects.toThrow();
      await expect(createShareLink({
        contentType: "collection", contentId: "collection-2",
        collection: { title: "Duplicate", promptIds: ["idea-wizard", "idea-wizard"] },
      })).rejects.toThrow();
      expect(await listShareLinks()).toEqual([]);
    });

    it("freezes workflow steps, notes and empty usage lists without leaking mutable state", async () => {
      const workflow = workflowDefinition();
      const expected = structuredClone(workflow);
      const link = await createShareLink({
        userId: "owner", contentType: "workflow", contentId: "workflow-1", workflow,
      });
      workflow.steps[0].note = "Changed before sharing";
      workflow.steps.reverse();
      workflow.whenToUse.push("Private context");
      link.workflow!.steps[0].promptId = "changed-prompt";
      const read = await getShareLinkByCode(link.linkCode);
      expect(read?.workflow).toEqual(expected);
      read!.workflow!.steps.pop();
      const listed = await listShareLinks({ userId: "owner" });
      listed[0].workflow!.steps[0].note = "Changed by list caller";
      const updated = await updateShareLinkSettings({ code: link.linkCode, userId: "owner", password: PASSWORD_1 });
      updated!.workflow!.whenToUse.push("Changed by settings caller");
      expect((await getShareLinkByCode(link.linkCode))?.workflow).toEqual(expected);
    });

    it("rejects extra workflow preparation data and definitions on unrelated content types", async () => {
      const workflow = { ...workflowDefinition(), context: "private preparation" };
      await expect(createShareLink({ contentType: "workflow", contentId: "workflow-1", workflow })).rejects.toThrow();
      await expect(createShareLink({ contentType: "prompt", contentId: "idea-wizard", workflow: workflowDefinition() })).rejects.toThrow();
      expect(await listShareLinks()).toEqual([]);
    });
  });

  describe("getShareLinkByCode", () => {
    it("retrieves a link by its code", async () => {
      const created = await createShareLink({
        contentType: "bundle",
        contentId: "bundle-1",
      });

      const found = await getShareLinkByCode(created.linkCode);
      expect(found).not.toBeNull();
      expect(found?.id).toBe(created.id);
    });

    it("returns null for unknown codes", async () => {
      expect(await getShareLinkByCode("nonexistent")).toBeNull();
    });
  });

  describe("listShareLinks", () => {
    it("returns all active links", async () => {
      await createShareLink({ contentType: "prompt", contentId: "p1" });
      await createShareLink({ contentType: "prompt", contentId: "p2" });

      const links = await listShareLinks();
      expect(links).toHaveLength(2);
    });

    it("filters by userId", async () => {
      await createShareLink({ contentType: "prompt", contentId: "p1", userId: "user-1" });
      await createShareLink({ contentType: "prompt", contentId: "p2", userId: "user-2" });

      const links = await listShareLinks({ userId: "user-1" });
      expect(links).toHaveLength(1);
      expect(links[0].contentId).toBe("p1");
    });

    it("excludes inactive links by default", async () => {
      const link = await createShareLink({ contentType: "prompt", contentId: "p1", userId: "owner" });
      await revokeShareLink(link.linkCode, "owner");

      expect(await listShareLinks()).toHaveLength(0);
      expect(await listShareLinks({ includeInactive: true })).toHaveLength(1);
    });
  });

  describe("revokeShareLink", () => {
    it("deactivates a link", async () => {
      const link = await createShareLink({ contentType: "prompt", contentId: "p1", userId: "owner" });
      const revoked = await revokeShareLink(link.linkCode, "owner");

      expect(revoked?.isActive).toBe(false);
    });

    it("returns null for unknown code", async () => {
      expect(await revokeShareLink("nonexistent", "owner")).toBeNull();
    });
  });

  describe("recordShareLinkView", () => {
    it("increments view count", async () => {
      const link = await createShareLink({ contentType: "prompt", contentId: "p1" });
      await recordShareLinkView({ code: link.linkCode, expectedPasswordHash: null });
      await recordShareLinkView({ code: link.linkCode, expectedPasswordHash: null });

      const updated = await getShareLinkByCode(link.linkCode);
      expect(updated?.viewCount).toBe(2);
    });

    it("returns null for unknown link code", async () => {
      const view = await recordShareLinkView({ code: "nonexistent", expectedPasswordHash: null });
      expect(view).toBeNull();
    });
  });

  describe("hashPassword + verifyPassword", () => {
    it("verifies correct password", () => {
      const hash = hashPassword(PASSWORD_1);
      expect(verifyPassword(PASSWORD_1, hash)).toBe(true);
    });

    it("rejects incorrect password", () => {
      const hash = hashPassword(PASSWORD_1);
      expect(verifyPassword(PASSWORD_2, hash)).toBe(false);
    });

    it("generates unique salts per hash", () => {
      const hash1 = hashPassword(PASSWORD_1);
      const hash2 = hashPassword(PASSWORD_1);
      expect(hash1).not.toBe(hash2); // Different salts
    });

    it("returns true when no password hash is set", () => {
      expect(verifyPassword("anything", null)).toBe(true);
      expect(verifyPassword("anything", undefined)).toBe(true);
    });
  });

  describe("updateShareLinkSettings", () => {
    it("updates password", async () => {
      const link = await createShareLink({ contentType: "prompt", contentId: "p1", userId: "owner" });
      const updated = await updateShareLinkSettings({
        code: link.linkCode,
        userId: "owner",
        password: PASSWORD_2,
      });

      expect(updated?.passwordHash).not.toBeNull();
      expect(verifyPassword(PASSWORD_2, updated?.passwordHash ?? null)).toBe(true);
    });

    it("removes password when set to null", async () => {
      const link = await createShareLink({
        contentType: "prompt",
        contentId: "p1",
        password: PASSWORD_1,
        userId: "owner",
      });

      const updated = await updateShareLinkSettings({
        code: link.linkCode,
        password: null,
        userId: "owner",
      });

      expect(updated?.passwordHash).toBeNull();
    });

    it("returns null for unknown code", async () => {
      expect(await updateShareLinkSettings({ code: "nonexistent", userId: "owner" })).toBeNull();
    });
  });
});

const redisConfig = { url: "https://share-redis.test", token: "test-share-token" };

describe("shared storage failure handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { url: redisConfig.url },
    { token: redisConfig.token },
    { url: "", token: "" },
    { url: "http://share-redis.test", token: redisConfig.token },
    { url: "https://user:password@share-redis.test", token: redisConfig.token },
    { url: "https://share-redis.test?token=secret", token: redisConfig.token },
  ])("never falls back to memory for incomplete or unsafe configuration %j", async (config) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = createShareLinkStore(config);
    await expect(client.createShareLink({ contentType: "prompt", contentId: "idea-wizard" }))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    new Response("offline", { status: 503 }),
    new Response(JSON.stringify({ error: "Redis failed" })),
    new Response(JSON.stringify({ result: true })),
    new Response("not json"),
  ])("does not acknowledge failed or malformed writes", async (response) => {
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const client = createShareLinkStore(redisConfig);
    await expect(client.createShareLink({ contentType: "prompt", contentId: "idea-wizard" }))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry an ambiguous network failure", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("connection closed after write"));
    vi.stubGlobal("fetch", fetchMock);
    const client = createShareLinkStore(redisConfig);
    await expect(client.createShareLink({ contentType: "prompt", contentId: "idea-wizard" }))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds stalled requests and rejects malformed stored records", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })));
    const client = createShareLinkStore(redisConfig);
    const pending = expect(client.getShareLinkByCode("ABCdef123456"))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
    vi.useRealTimers();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: "{}" }))));
    await expect(client.getShareLinkByCode("ABCdef123456"))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
  });
});

// This suite runs the shipped EVAL programs in a real, isolated Redis process.
// Provide redis-server and redis-cli paths; only the REST transport is adapted.
const redisServerPath = process.env.JFP_TEST_REDIS_SERVER;
const redisCliPath = process.env.JFP_TEST_REDIS_CLI;
const execFileAsync = promisify(execFile);

describe.skipIf(!redisServerPath || !redisCliPath)("shared storage with real Redis", () => {
  let server: ChildProcess;
  let socket: string;

  async function redis(args: Array<string | number>): Promise<unknown> {
    const { stdout } = await execFileAsync(redisCliPath!, [
      "-s", socket, "--json", ...args.map(String),
    ], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  const restTransport = async (_url: unknown, init?: RequestInit) => {
    expect(_url).toBe(redisConfig.url);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${redisConfig.token}`);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const command = JSON.parse(String(init?.body)) as Array<string | number>;
    return new Response(JSON.stringify({ result: await redis(command) }), {
      headers: { "Content-Type": "application/json" },
    });
  };

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "jfp-share-redis-"));
    socket = join(directory, "redis.sock");
    server = spawn(redisServerPath!, [
      "--port", "0", "--unixsocket", socket, "--save", "", "--appendonly", "no",
      "--dir", directory,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Redis did not become ready")), 5000);
      server.once("error", (error) => { clearTimeout(timer); reject(error); });
      server.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Redis exited: ${code}\n${output}`)); });
      server.stderr?.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8000); });
      server.stdout?.on("data", (data: Buffer) => {
        output = (output + data.toString()).slice(-8000);
        if (data.toString().includes("Ready to accept connections")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  });

  beforeEach(async () => {
    await redis(["FLUSHDB"]);
    clearStore();
    vi.stubGlobal("fetch", vi.fn(restTransport));
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    if (!server?.pid || server.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      server.once("exit", () => resolve());
      server.kill("SIGTERM");
    });
  });

  it("reads and manages links across independent instances without process memory", async () => {
    const first = createShareLinkStore(redisConfig);
    const link = await first.createShareLink({
      userId: "owner-a", contentType: "prompt", contentId: "idea-wizard", password: PASSWORD_1,
    });
    await first.createShareLink({ userId: "owner-b", contentType: "bundle", contentId: "getting-started" });
    clearStore();
    const restarted = createShareLinkStore(redisConfig);
    expect(await restarted.getShareLinkByCode(link.linkCode)).toEqual(link);
    expect(await restarted.listShareLinks({ userId: "owner-a" })).toEqual([link]);
    const updated = await restarted.updateShareLinkSettings({
      code: link.linkCode, userId: "owner-a", password: PASSWORD_2,
    });
    expect(verifyPassword(PASSWORD_2, updated?.passwordHash)).toBe(true);
    expect(verifyPassword(PASSWORD_1, (await first.getShareLinkByCode(link.linkCode))?.passwordHash)).toBe(false);
    await restarted.revokeShareLink(link.linkCode, "owner-a");
    expect((await first.getShareLinkByCode(link.linkCode))?.isActive).toBe(false);
    expect(await first.listShareLinks({ userId: "owner-a" })).toEqual([]);
    expect(await first.listShareLinks({ userId: "owner-a", includeInactive: true })).toHaveLength(1);
  });

  it("atomically preserves view increments and unrelated concurrent settings changes", async () => {
    const first = createShareLinkStore(redisConfig);
    const second = createShareLinkStore(redisConfig);
    const link = await first.createShareLink({
      userId: "owner", contentType: "prompt", contentId: "idea-wizard", password: PASSWORD_1,
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const views = Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second)
      .recordShareLinkView({ code: link.linkCode, expectedPasswordHash: link.passwordHash ?? null }));
    const results = await Promise.all([
      ...views, second.updateShareLinkSettings({ code: link.linkCode, userId: "owner", expiresAt }),
    ]);
    expect(results.every(Boolean)).toBe(true);
    const updated = await createShareLinkStore(redisConfig).getShareLinkByCode(link.linkCode);
    expect(updated?.viewCount).toBe(40);
    expect(updated?.expiresAt).toBe(expiresAt);
    expect(updated?.passwordHash).toBe(link.passwordHash);

    // Independent field updates must not write an old whole-record snapshot.
    await Promise.all([
      first.updateShareLinkSettings({ code: link.linkCode, userId: "owner", password: null }),
      second.updateShareLinkSettings({ code: link.linkCode, userId: "owner", expiresAt: null }),
    ]);
    expect(await first.getShareLinkByCode(link.linkCode)).toMatchObject({
      viewCount: 40, expiresAt: null, passwordHash: null,
    });
  });

  it("preserves collection membership across instances and access-control changes", async () => {
    const collection = { title: "Team prompts", promptIds: ["readme-reviser", "idea-wizard"] };
    const first = createShareLinkStore(redisConfig);
    const link = await first.createShareLink({
      userId: "owner", contentType: "collection", contentId: "collection-1", collection,
      password: PASSWORD_1,
    });
    collection.promptIds.reverse();
    clearStore();
    const second = createShareLinkStore(redisConfig);
    expect((await second.getShareLinkByCode(link.linkCode))?.collection).toEqual(link.collection);
    const changed = await second.updateShareLinkSettings({
      code: link.linkCode, userId: "owner", password: PASSWORD_2,
    });
    expect(changed?.collection).toEqual(link.collection);
    expect(await first.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: link.passwordHash ?? null })).toBeNull();
    expect((await first.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: changed?.passwordHash ?? null }))?.collection)
      .toEqual(link.collection);
    expect((await second.listShareLinks({ userId: "owner" }))[0].collection).toEqual(link.collection);
    await second.revokeShareLink(link.linkCode, "owner");
    expect(await first.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: changed?.passwordHash ?? null })).toBeNull();
    expect((await first.getShareLinkByCode(link.linkCode))?.collection).toEqual(link.collection);
  });

  it("preserves repeated workflow steps and empty arrays through real Lua mutations", async () => {
    const workflow = workflowDefinition();
    const expected = structuredClone(workflow);
    const first = createShareLinkStore(redisConfig);
    const link = await first.createShareLink({
      userId: "owner", contentType: "workflow", contentId: "workflow-1", workflow,
      password: PASSWORD_1,
    });
    workflow.steps.reverse();
    workflow.steps[0].note = "Caller mutation";
    clearStore();
    const second = createShareLinkStore(redisConfig);
    expect((await second.getShareLinkByCode(link.linkCode))?.workflow).toEqual(expected);
    const changed = await second.updateShareLinkSettings({
      code: link.linkCode, userId: "owner", password: PASSWORD_2,
    });
    expect(changed?.workflow).toEqual(expected);
    expect(await first.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: link.passwordHash ?? null })).toBeNull();
    const viewed = await first.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: changed?.passwordHash ?? null });
    expect(viewed?.workflow).toEqual(expected);
    expect(viewed?.viewCount).toBe(1);
    expect((await second.listShareLinks({ userId: "owner" }))[0].workflow).toEqual(expected);
    await second.revokeShareLink(link.linkCode, "owner");
    expect(await first.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: changed?.passwordHash ?? null })).toBeNull();
    const persisted = await first.getShareLinkByCode(link.linkCode);
    expect(persisted?.workflow).toEqual(expected);
    expect(persisted?.isActive).toBe(false);
    const stored = JSON.parse(String(await redis(["GET", `jfp:{share-links:v1}:link:${link.linkCode}`])));
    expect(typeof stored.workflow).toBe("string");
    expect(JSON.parse(stored.workflow)).toEqual(expected);
  });

  it("enforces ownership inside mutations and never resurrects a revoked link", async () => {
    const client = createShareLinkStore(redisConfig);
    const link = await client.createShareLink({
      userId: "owner", contentType: "prompt", contentId: "idea-wizard",
    });
    expect(await client.updateShareLinkSettings({ code: link.linkCode, userId: "stranger", password: "changed" })).toBeNull();
    expect(await client.revokeShareLink(link.linkCode, "stranger")).toBeNull();
    expect(await client.getShareLinkByCode(link.linkCode)).toEqual(link);
    await Promise.all([
      client.revokeShareLink(link.linkCode, "owner"),
      client.updateShareLinkSettings({ code: link.linkCode, userId: "owner", password: PASSWORD_1 }),
    ]);
    expect((await client.getShareLinkByCode(link.linkCode))?.isActive).toBe(false);
    expect(await client.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: null })).toBeNull();
  });

  it("rechecks password and expiration atomically after a caller's earlier read", async () => {
    const client = createShareLinkStore(redisConfig);
    const link = await client.createShareLink({
      userId: "owner", contentType: "prompt", contentId: "idea-wizard",
    });
    const protectedLink = await client.updateShareLinkSettings({
      code: link.linkCode, userId: "owner", password: PASSWORD_1,
    });
    expect(await client.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: null })).toBeNull();
    expect(await client.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: protectedLink?.passwordHash ?? null }))
      .toMatchObject({ viewCount: 1 });
    await client.updateShareLinkSettings({
      code: link.linkCode, userId: "owner", expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(await client.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: protectedLink?.passwordHash ?? null })).toBeNull();
    expect((await client.getShareLinkByCode(link.linkCode))?.viewCount).toBe(1);
  });

  it("uses Redis time when a request expires during transport", async () => {
    const client = createShareLinkStore(redisConfig);
    const expiresAtMs = Date.now() + 500;
    const link = await client.createShareLink({
      contentType: "prompt", contentId: "idea-wizard", expiresAt: new Date(expiresAtMs).toISOString(),
    });
    const earlierRead = await client.getShareLinkByCode(link.linkCode);
    expect(earlierRead?.isActive).toBe(true);
    expect(Date.now()).toBeLessThan(expiresAtMs);
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      // The request starts while valid, but Redis receives it after expiry.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAtMs - Date.now()) + 100));
      return restTransport(url, init);
    }));
    expect(await client.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: null })).toBeNull();
    vi.stubGlobal("fetch", vi.fn(restTransport));
    expect((await client.getShareLinkByCode(link.linkCode))?.viewCount).toBe(0);
    expect(await redis(["LLEN", `jfp:{share-links:v1}:views:${link.linkCode}`])).toBe(0);
  });

  it.each(["all", "owner"] as const)("rejects a corrupt %s index before creating or changing records", async (index) => {
    const prefix = "jfp:{share-links:v1}:";
    const ownerId = "owner";
    const indexKey = index === "all"
      ? `${prefix}all`
      : `${prefix}owner:${createHash("sha256").update(ownerId).digest("hex")}`;
    const client = createShareLinkStore(redisConfig);
    await redis(["SET", indexKey, "unexpected type"]);
    await expect(client.createShareLink({ userId: ownerId, contentType: "prompt", contentId: "idea-wizard" }))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(await redis(["KEYS", `${prefix}link:*`])).toEqual([]);

    await redis(["DEL", indexKey]);
    const link = await client.createShareLink({ userId: ownerId, contentType: "prompt", contentId: "idea-wizard" });
    const originalRecord = await redis(["GET", `${prefix}link:${link.linkCode}`]);
    await redis(["SET", indexKey, "unexpected type"]);
    await expect(client.updateShareLinkSettings({ code: link.linkCode, userId: ownerId, password: PASSWORD_1 }))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    await expect(client.revokeShareLink(link.linkCode, ownerId)).rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(await redis(["GET", `${prefix}link:${link.linkCode}`])).toBe(originalRecord);
    expect(await redis(["GET", indexKey])).toBe("unexpected type");
  });

  it("does not increment views when the history key has an incompatible type", async () => {
    const client = createShareLinkStore(redisConfig);
    const link = await client.createShareLink({ contentType: "prompt", contentId: "idea-wizard" });
    const viewsKey = `jfp:{share-links:v1}:views:${link.linkCode}`;
    await redis(["SET", viewsKey, "unexpected type"]);
    await expect(client.recordShareLinkView({ code: link.linkCode, expectedPasswordHash: null }))
      .rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(await client.getShareLinkByCode(link.linkCode)).toEqual(link);
    expect(await redis(["GET", viewsKey])).toBe("unexpected type");
  });

  it("preserves durable data through backend outages without inventing local success", async () => {
    const client = createShareLinkStore(redisConfig);
    const link = await client.createShareLink({
      userId: "owner", contentType: "prompt", contentId: "idea-wizard",
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("backend unavailable")));
    await expect(client.getShareLinkByCode(link.linkCode)).rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    await expect(client.revokeShareLink(link.linkCode, "owner")).rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    await expect(client.createShareLink({ contentType: "prompt", contentId: "other" })).rejects.toBeInstanceOf(ShareLinkStoreUnavailableError);
    expect(await createShareLinkStore({}).listShareLinks()).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(restTransport));
    expect(await createShareLinkStore(redisConfig).getShareLinkByCode(link.linkCode)).toEqual(link);
    expect(await client.listShareLinks()).toHaveLength(1);
  });
});

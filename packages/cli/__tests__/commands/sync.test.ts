/**
 * Tests for sync command — status and sync operations
 *
 * Uses mocked fetch and temp directories for offline library.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { join } from "path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { readOfflineLibrary } from "../../src/lib/offline";
import { prompts as registryPrompts } from "@jeffreysprompts/core/prompts";

let testDir: string;
let originalJfpHome: string | undefined;
let originalXdgConfigHome: string | undefined;

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalWrite = process.stdout.write;
const originalError = console.error;
const originalExit = process.exit;
const originalFetch = globalThis.fetch;
let originalJfpToken: string | undefined;

let syncCommand: typeof import("../../src/commands/sync").syncCommand;
let vaultSyncCompatCommand: typeof import("../../src/commands/sync").vaultSyncCompatCommand;

beforeAll(async () => {
  testDir = mkdtempSync(join(tmpdir(), "jfp-sync-test-"));
  originalJfpHome = process.env.JFP_HOME;
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  originalJfpToken = process.env.JFP_TOKEN;
  process.env.JFP_HOME = testDir;
  process.env.XDG_CONFIG_HOME = join(testDir, ".config");
  const configDir = join(testDir, ".config", "jfp");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeFileSync(join(configDir, "registry.json"), JSON.stringify({ prompts: registryPrompts, version: "sync-test" }));

  const mod = await import("../../src/commands/sync");
  syncCommand = mod.syncCommand;
  vaultSyncCompatCommand = mod.vaultSyncCompatCommand;
});

afterAll(() => {
  if (originalJfpHome === undefined) {
    delete process.env.JFP_HOME;
  } else {
    process.env.JFP_HOME = originalJfpHome;
  }
  if (originalXdgConfigHome === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  }
  if (originalJfpToken === undefined) {
    delete process.env.JFP_TOKEN;
  } else {
    process.env.JFP_TOKEN = originalJfpToken;
  }
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;

  console.log = (...args: unknown[]) => {
    output.push(args.join(" "));
  };
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ) => {
    output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.(null);
    return true;
  }) as typeof process.stdout.write;
  console.error = (...args: unknown[]) => {
    errors.push(args.join(" "));
  };
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`process.exit(${code})`);
  }) as never;
  if (originalJfpToken === undefined) {
    delete process.env.JFP_TOKEN;
  } else {
    process.env.JFP_TOKEN = originalJfpToken;
  }
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalWrite;
  console.error = originalError;
  process.exit = originalExit;
  globalThis.fetch = originalFetch;
  if (originalJfpToken === undefined) {
    delete process.env.JFP_TOKEN;
  } else {
    process.env.JFP_TOKEN = originalJfpToken;
  }
});

// Prompt-focused unit fixtures provide a complete, empty bookmark snapshot.
function withEmptySaved(handler: typeof fetch): typeof fetch {
  return (async (input, init) => {
    if (new URL(String(input)).pathname === "/api/cli/saved") {
      return Response.json({ ok: true, data: { saved: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } } });
    }
    return handler(input, init);
  }) as typeof fetch;
}

describe("syncCommand", () => {
  it("shows status in JSON mode (never synced)", async () => {
    await syncCommand({ status: true, json: true });
    expect(exitCode).toBeUndefined();
    const json = JSON.parse(output.join(""));
    expect(json.synced).toBe(false);
    expect(json.lastSync).toBeNull();
    expect(json.promptCount).toBe(0);
  });

  it("requires authentication for sync", async () => {
    // Without credentials, sync should fail
    try {
      await syncCommand({ json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit(1)") throw e;
    }
    expect(exitCode).toBe(1);
    const json = JSON.parse(output.join(""));
    expect(json.error).toBe(true);
    expect(json.code).toBe("not_authenticated");
  });

  it("routes obsolete vault sync action through the canonical sync command", async () => {
    process.env.JFP_TOKEN = "test-access-token";
    const requests: URL[] = [];

    globalThis.fetch = withEmptySaved((async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);

      expect(init?.method).toBe("GET");
      expect(url.pathname).toBe("/api/cli/prompts");

      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            prompts: [],
            pagination: {
              page: 1,
              limit: 100,
              total: 0,
              hasMore: false,
            },
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }) as typeof fetch);

    await vaultSyncCompatCommand("sync", { json: true });

    expect(exitCode).toBeUndefined();
    expect(requests).toHaveLength(1);
    const json = JSON.parse(output.join(""));
    expect(json.synced).toBe(true);
    expect(json.totalPrompts).toBe(0);
  });

  it("returns a structured error for unsupported vault actions", async () => {
    try {
      await vaultSyncCompatCommand("init", { json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit(1)") throw e;
    }

    expect(exitCode).toBe(1);
    const json = JSON.parse(output.join(""));
    expect(json.error).toBe(true);
    expect(json.code).toBe("deprecated_command");
    expect(json.replacement).toBe("jfp sync");
  });

  it("returns a structured error when a prompts page contains malformed entries", async () => {
    process.env.JFP_TOKEN = "test-access-token";

    globalThis.fetch = withEmptySaved((async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            prompts: [null],
            pagination: {
              page: 1,
              limit: 100,
              total: 1,
              hasMore: false,
            },
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      )) as typeof fetch);

    try {
      await syncCommand({ json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit(1)") throw e;
    }

    expect(exitCode).toBe(1);
    const json = JSON.parse(output.join(""));
    expect(json.error).toBe(true);
    expect(json.code).toBe("invalid_sync_payload");
    expect(json.message).toContain("invalid prompt");
  });

  it("syncs library from the canonical prompts endpoint", async () => {
    process.env.JFP_TOKEN = "test-access-token";
    const requests: URL[] = [];
    let promptOneContent = "First prompt content";

    globalThis.fetch = withEmptySaved((async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);

      expect(init?.method).toBe("GET");
      expect(url.pathname).toBe("/api/cli/prompts");
      expect(url.searchParams.get("limit")).toBe("100");

      const page = url.searchParams.get("page");
      const prompts =
        page === "1"
          ? [
              {
                id: "prompt-one",
                title: "Prompt One",
                description: "First synced prompt",
                content: promptOneContent,
                category: "workflow",
                tags: ["sync"],
                sources: ["mine"],
                updatedAt: "2026-05-03T12:00:00.000Z",
              },
            ]
          : [
              {
                id: "prompt-two",
                title: "Prompt Two",
                content: "Second prompt content",
                category: null,
                tags: [],
                sources: ["mine"],
                updated_at: "2026-05-03T12:01:00.000Z",
              },
            ];

      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            prompts,
            pagination: {
              page: Number(page),
              limit: 100,
              total: 2,
              hasMore: page === "1",
            },
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }) as typeof fetch);

    await syncCommand({ json: true });

    expect(exitCode).toBeUndefined();
    expect(requests.map((url) => url.pathname)).toEqual([
      "/api/cli/prompts",
      "/api/cli/prompts",
    ]);

    const payload = JSON.parse(output.join(""));
    expect(payload.synced).toBe(true);
    expect(payload.changedPrompts).toBe(2);
    expect(payload.newPrompts).toBe(2);
    expect(payload.totalPrompts).toBe(2);

    const cached = JSON.parse(
      readFileSync(join(testDir, ".config", "jfp", "library", "prompts.json"), "utf-8")
    );
    expect(cached.prompts).toHaveLength(2);
    expect(cached.prompts[0]).toMatchObject({
      id: "prompt-one",
      saved_at: "2026-05-03T12:00:00.000Z",
    });
    expect(cached.prompts[1]).toMatchObject({
      id: "prompt-two",
      saved_at: "2026-05-03T12:01:00.000Z",
    });

    output = [];
    errors = [];
    exitCode = undefined;
    requests.length = 0;
    promptOneContent = "Updated first prompt content";

    await syncCommand({ json: true });

    const updatedPayload = JSON.parse(output.join(""));
    expect(updatedPayload.synced).toBe(true);
    expect(updatedPayload.changedPrompts).toBe(1);
    expect(updatedPayload.newPrompts).toBe(0);
    expect(updatedPayload.removedPrompts).toBe(0);
    expect(updatedPayload.totalPrompts).toBe(2);

    // Deleting a prompt on the server removes it from local cache and reports removedPrompts
    output = [];
    errors = [];
    exitCode = undefined;
    globalThis.fetch = withEmptySaved((async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            prompts: [
              {
                id: "prompt-one",
                title: "Prompt One",
                description: "First synced prompt",
                content: promptOneContent,
                category: "workflow",
                tags: ["sync"],
                sources: ["mine"],
                updatedAt: "2026-05-03T12:00:00.000Z",
              },
            ],
            pagination: {
              page: 1,
              limit: 100,
              total: 1,
              hasMore: false,
            },
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      )) as typeof fetch);

    await syncCommand({ json: true });

    const deletionPayload = JSON.parse(output.join(""));
    expect(deletionPayload.synced).toBe(true);
    expect(deletionPayload.changedPrompts).toBe(1);
    expect(deletionPayload.newPrompts).toBe(0);
    expect(deletionPayload.removedPrompts).toBe(1);
    expect(deletionPayload.totalPrompts).toBe(1);

    const cachedAfterDeletion = JSON.parse(
      readFileSync(join(testDir, ".config", "jfp", "library", "prompts.json"), "utf-8")
    );
    expect(cachedAfterDeletion.prompts).toHaveLength(1);
    expect(cachedAfterDeletion.prompts[0].id).toBe("prompt-one");
  });
});

describe("sync snapshot integrity over HTTP", () => {
  const serverPrompt = (id: string) => ({
    id,
    title: `Prompt ${id}`,
    content: `Content for ${id}`,
    sources: ["mine"],
    source: "mine",
    updatedAt: "2026-05-03T12:00:00.000Z",
  });

  const page = (
    prompts: unknown[],
    total: number,
    hasMore: boolean,
    pageNumber = 1
  ) => ({
    prompts,
    pagination: { page: pageNumber, limit: 100, total, hasMore },
  });

  // Run the actual CLI against a local HTTP server. No fetch, storage, auth, or
  // process-exit mocks: a failed download must leave both files byte-for-byte
  // intact, release the lock, and return one machine-readable error.
  async function runSnapshot(pages: unknown[], extraArgs: string[] = []) {
    const caseDir = mkdtempSync(join(testDir, "snapshot-"));
    const libraryDir = join(caseDir, ".config", "jfp", "library");
    mkdirSync(libraryDir, { recursive: true });
    writeFileSync(join(libraryDir, "..", "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
    writeFileSync(join(libraryDir, "..", "registry.json"), JSON.stringify({ prompts: registryPrompts, version: "sync-test" }));
    const libraryPath = join(libraryDir, "prompts.json");
    const metaPath = join(libraryDir, "sync.meta.json");
    const beforeLibrary = JSON.stringify([
      { id: "keep-one", title: "Keep one", content: "My offline work", saved_at: "2026-05-01T00:00:00Z" },
      { id: "keep-two", title: "Keep two", content: "Also keep", saved_at: "2026-05-01T00:00:00Z" },
    ], null, 2) + "\n";
    const beforeMeta = JSON.stringify({
      lastSync: "2026-05-01T00:00:00Z", promptCount: 2, version: "1.0.0",
    }, null, 2) + "\n";
    writeFileSync(libraryPath, beforeLibrary);
    writeFileSync(metaPath, beforeMeta);

    const requests: { page: number; authorization: string | null; pathname: string }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const requestedPage = Number(url.searchParams.get("page"));
        requests.push({
          page: requestedPage,
          authorization: request.headers.get("Authorization"),
          pathname: url.pathname,
        });
        if (url.pathname === "/api/cli/saved") {
          return Response.json({ ok: true, data: { saved: [], pagination: { page: 1, limit: 100, total: 0, hasMore: false } } });
        }
        const payload = pages[requestedPage - 1];
        if (payload instanceof Response) return payload.clone();
        return payload === undefined
          ? Response.json({ error: "Unexpected page request" }, { status: 500 })
          : Response.json({ ok: true, data: payload });
      },
    });

    try {
      const env = {
        ...process.env,
        JFP_HOME: caseDir,
        XDG_CONFIG_HOME: "",
        JFP_TOKEN: "sync-http-test",
        JFP_PREMIUM_API_URL: new URL("/api", server.url).href,
      };
      const child = Bun.spawn([
        process.execPath,
        join(import.meta.dir, "../../../../jfp.ts"),
        "sync", "--json", ...extraArgs,
      ], { env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(requests.every((request) => request.authorization === "Bearer sync-http-test"
        && ["/api/cli/prompts", "/api/cli/saved"].includes(request.pathname))).toBe(true);
      expect(existsSync(join(libraryDir, ".sync.lock"))).toBe(false);
      return {
        exit, payload: JSON.parse(stdout), requests,
        beforeLibrary, beforeMeta,
        library: readFileSync(libraryPath, "utf8"),
        meta: readFileSync(metaPath, "utf8"),
        readable: readOfflineLibrary(env),
      };
    } finally {
      server.stop(true);
    }
  }

  const unsafeSnapshots: { name: string; pages: unknown[] }[] = [
    { name: "missing source membership", pages: [page([{ ...serverPrompt("new-one"), sources: undefined }], 1, false)] },
    { name: "contradictory source membership", pages: [page([{ ...serverPrompt("new-one"), source: "saved" }], 1, false)] },
    { name: "invalid source membership", pages: [page([{ ...serverPrompt("new-one"), sources: ["public"] }], 1, false)] },
    { name: "a prematurely terminated first page", pages: [page([serverPrompt("new-one")], 2, false)] },
    { name: "a truncated later page", pages: [
      page([serverPrompt("new-one")], 3, true), page([serverPrompt("new-two")], 3, false, 2),
    ] },
    { name: "missing pagination", pages: [{ prompts: [] }] },
    { name: "a missing completion flag", pages: [{ prompts: [], pagination: { total: 0 } }] },
    { name: "a non-boolean completion flag", pages: [{ prompts: [], pagination: { total: 0, hasMore: "false" } }] },
    { name: "a negative total", pages: [page([], -1, false)] },
    { name: "a fractional total", pages: [page([serverPrompt("new-one")], 1.5, false)] },
    { name: "an unsafe integer total", pages: [page([], Number.MAX_SAFE_INTEGER + 1, false)] },
    { name: "a changing total", pages: [
      page([serverPrompt("new-one")], 2, true), page([serverPrompt("new-two")], 3, false, 2),
    ] },
    { name: "too many prompts for the total", pages: [page([serverPrompt("new-one")], 0, false)] },
    { name: "an empty page that claims more data", pages: [page([], 2, true)] },
    { name: "more pages after the declared total", pages: [page([serverPrompt("new-one")], 1, true)] },
    { name: "a mismatched page number", pages: [page([serverPrompt("new-one")], 1, false, 2)] },
    { name: "duplicate IDs on one page", pages: [page([serverPrompt("same"), serverPrompt("same")], 2, false)] },
    { name: "overlapping pages", pages: [
      page([serverPrompt("same")], 2, true), page([serverPrompt("same")], 2, false, 2),
    ] },
    { name: "an unsafe prompt ID", pages: [page([{ ...serverPrompt("new-one"), id: "../hidden" }], 1, false)] },
    { name: "a blank prompt title", pages: [page([{ ...serverPrompt("new-one"), title: " \n " }], 1, false)] },
    { name: "a blank prompt body", pages: [page([{ ...serverPrompt("new-one"), content: " \n " }], 1, false)] },
    { name: "a blank saved timestamp", pages: [page([{ ...serverPrompt("new-one"), saved_at: " " }], 1, false)] },
    { name: "a missing saved timestamp", pages: [page([{ id: "new-one", title: "New", content: "Content" }], 1, false)] },
    { name: "an invalid page size", pages: [{ ...page([], 0, false), pagination: { total: 0, hasMore: false, limit: 0 } }] },
  ];

  for (const scenario of unsafeSnapshots) {
    it(`preserves the existing library and metadata for ${scenario.name}`, async () => {
      const result = await runSnapshot(scenario.pages);
      expect(result.exit).toBe(1);
      expect(result.payload).toMatchObject({ error: true, code: "invalid_sync_payload" });
      expect(result.library).toBe(result.beforeLibrary);
      expect(result.meta).toBe(result.beforeMeta);
      expect(result.readable.map((prompt) => prompt.id)).toEqual(["keep-one", "keep-two"]);
    });
  }

  it("preserves the snapshot when a later HTTP request fails", async () => {
    const result = await runSnapshot([
      page([serverPrompt("new-one")], 2, true),
      Response.json({ error: "Temporary server failure" }, { status: 503 }),
    ]);
    expect(result.exit).toBe(1);
    expect(result.payload.code).toBe("sync_failed");
    expect(result.library).toBe(result.beforeLibrary);
    expect(result.meta).toBe(result.beforeMeta);
  });

  it("does not bypass snapshot validation with --force", async () => {
    const result = await runSnapshot([page([], 2, false)], ["--force"]);
    expect(result.exit).toBe(1);
    expect(result.payload.code).toBe("invalid_sync_payload");
    expect(result.library).toBe(result.beforeLibrary);
    expect(result.meta).toBe(result.beforeMeta);
  });

  it("replaces a complete paginated snapshot with exactly the readable prompts", async () => {
    const result = await runSnapshot([
      page([serverPrompt("new-one")], 2, true),
      page([{ ...serverPrompt("new-two"), tags: ["sync"], description: "Offline description" }], 2, false, 2),
    ]);
    expect(result.exit).toBe(0);
    expect(result.payload).toMatchObject({
      synced: true, totalPrompts: 2, expectedTotal: 2, newPrompts: 2, removedPrompts: 2,
    });
    expect(result.requests.filter((request) => request.pathname === "/api/cli/prompts").map((request) => request.page)).toEqual([1, 2]);
    expect(result.readable).toEqual(JSON.parse(result.library).prompts);
    expect(result.readable.map((prompt) => prompt.id)).toEqual(["new-one", "new-two"]);
    expect(JSON.parse(result.meta).promptCount).toBe(2);
  });

  it("accepts an explicitly complete empty snapshot and reports removals", async () => {
    const result = await runSnapshot([page([], 0, false)]);
    expect(result.exit).toBe(0);
    expect(result.payload).toMatchObject({ synced: true, totalPrompts: 0, removedPrompts: 2 });
    expect(result.readable).toEqual([]);
    expect(JSON.parse(result.meta).promptCount).toBe(0);
  });
});

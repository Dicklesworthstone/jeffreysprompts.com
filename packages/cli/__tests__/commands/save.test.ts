/**
 * Save Command Tests
 *
 * Tests for saving prompts to user's premium account:
 * - Prompt validation (must exist in registry)
 * - Authentication checks
 * - Premium tier requirements
 * - API error handling
 */
import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { getPrompt } from "@jeffreysprompts/core/prompts";

// Test directory setup
let TEST_DIR: string;
let FAKE_HOME: string;
let FAKE_CONFIG: string;

// Store original env vars
const originalEnv = { ...process.env };

// Store original console methods and fetch
const originalLog = console.log;
const originalError = console.error;
const originalFetch = globalThis.fetch;
const originalExit = process.exit;

// Capture console output
let consoleOutput: string[] = [];

// Setup for each test
function setupTest() {
  TEST_DIR = join(tmpdir(), "jfp-save-test-" + Date.now() + "-" + Math.random().toString(36).slice(2));
  FAKE_HOME = join(TEST_DIR, "home");
  FAKE_CONFIG = join(FAKE_HOME, ".config");

  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(FAKE_HOME, { recursive: true });

  process.env.HOME = FAKE_HOME;
  process.env.JFP_HOME = FAKE_HOME;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.JFP_TOKEN;
  process.env.JFP_PREMIUM_API_URL = "https://test-api.example.com/api";
  const configDir = join(FAKE_CONFIG, "jfp");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeFileSync(join(configDir, "registry.json"), JSON.stringify({
    prompts: [getPrompt("idea-wizard")], version: "save-test", bundles: [], workflows: [],
  }));

  consoleOutput = [];
  console.log = (...args: unknown[]) => {
    consoleOutput.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    consoleOutput.push(args.map(String).join(" "));
  };
}

function cleanupTest() {
  Object.keys(process.env).forEach((key) => {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  });
  Object.assign(process.env, originalEnv);

  console.log = originalLog;
  console.error = originalError;
  globalThis.fetch = originalFetch;
  process.exit = originalExit;

  try {
    rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

function createCredentialsFile(options: { tier?: string; expired?: boolean } = {}) {
  const credDir = join(FAKE_CONFIG, "jfp");
  mkdirSync(credDir, { recursive: true });

  const expiresAt = options.expired
    ? new Date(Date.now() - 60 * 60 * 1000).toISOString()
    : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  const creds = {
    access_token: "test-token-12345",
    refresh_token: "refresh-token-67890",
    expires_at: expiresAt,
    email: "test@example.com",
    tier: options.tier ?? "premium",
    user_id: "user-123",
  };

  writeFileSync(join(credDir, "credentials.json"), JSON.stringify(creds, null, 2));
  return creds;
}

describe("saveCommand - prompt validation", () => {
  beforeEach(setupTest);
  afterEach(cleanupTest);

  it("returns not_found for non-existent prompt", async () => {
    const { saveCommand } = await import("../../src/commands/save");

    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("EXIT_" + code);
    }) as never;

    try {
      await saveCommand("nonexistent-prompt-xyz", { json: true });
    } catch (e) {
      // Expected
    }

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("not_found");
    expect(exitCode).toBe(1);
  });
});

describe("saveCommand - authentication checks", () => {
  beforeEach(setupTest);
  afterEach(cleanupTest);

  it("returns not_authenticated when not logged in", async () => {
    const { saveCommand } = await import("../../src/commands/save");

    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("EXIT_" + code);
    }) as never;

    try {
      await saveCommand("idea-wizard", { json: true });
    } catch (e) {
      // Expected
    }

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("not_authenticated");
    expect(parsed.hint).toContain("jfp login");
    expect(exitCode).toBe(1);
  });
});

describe("saveCommand - tier checks", () => {
  beforeEach(setupTest);
  afterEach(cleanupTest);

  it("returns requires_premium for free tier users", async () => {
    createCredentialsFile({ tier: "free" });
    const { saveCommand } = await import("../../src/commands/save");

    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("EXIT_" + code);
    }) as never;

    try {
      await saveCommand("idea-wizard", { json: true });
    } catch (e) {
      // Expected
    }

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("requires_premium");
    expect(parsed.tier).toBe("free");
    expect(exitCode).toBe(1);
  });
});

describe("saveCommand - API integration", () => {
  beforeEach(setupTest);
  afterEach(cleanupTest);

  it("saves prompt successfully", async () => {
    createCredentialsFile({ tier: "premium" });
    const { saveCommand } = await import("../../src/commands/save");

    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: "bookmark-idea-wizard",
            promptId: "idea-wizard",
            savedAt: "2026-01-11T01:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    await saveCommand("idea-wizard", { json: true });

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.saved).toBe(true);
    expect(parsed.prompt_id).toBe("idea-wizard");
  });

  it("handles already saved prompt", async () => {
    createCredentialsFile({ tier: "premium" });
    const { saveCommand } = await import("../../src/commands/save");

    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "already_saved", code: "already_saved" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    await saveCommand("idea-wizard", { json: true });

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.already_saved).toBe(true);
    // Should not exit with error
  });

  it("handles 401 auth error from API", async () => {
    createCredentialsFile({ tier: "premium" });
    const { saveCommand } = await import("../../src/commands/save");

    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("EXIT_" + code);
    }) as never;

    try {
      await saveCommand("idea-wizard", { json: true });
    } catch (e) {
      // Expected
    }

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("session_expired");
    expect(exitCode).toBe(1);
  });

  it("handles 403 permission error from API", async () => {
    createCredentialsFile({ tier: "premium" });
    const { saveCommand } = await import("../../src/commands/save");

    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("EXIT_" + code);
    }) as never;

    try {
      await saveCommand("idea-wizard", { json: true });
    } catch (e) {
      // Expected
    }

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("requires_premium");
    expect(exitCode).toBe(1);
  });

  it("handles network error", async () => {
    createCredentialsFile({ tier: "premium" });
    const { saveCommand } = await import("../../src/commands/save");

    globalThis.fetch = mock(() => Promise.reject(new Error("Network unreachable")));

    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("EXIT_" + code);
    }) as never;

    try {
      await saveCommand("idea-wizard", { json: true });
    } catch (e) {
      // Expected
    }

    const output = consoleOutput.join("\n");
    const parsed = JSON.parse(output);

    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("save_failed");
    expect(exitCode).toBe(1);
  });
});

describe("saveCommand - offline library consistency", () => {
  beforeEach(() => {
    setupTest();
    createCredentialsFile({ tier: "premium" });
    process.exit = ((code?: number) => { throw new Error(`process.exit(${code})`); }) as never;
  });
  afterEach(cleanupTest);

  it("refuses to mutate the account while a library sync owns the lock", async () => {
    const { saveCommand } = await import("../../src/commands/save");
    const { acquireSyncLock, releaseSyncLock, getLockPath, getLibraryPath } = await import("../../src/lib/offline");
    const fetchMock = mock(() => Promise.resolve(Response.json({ saved: true })));
    globalThis.fetch = fetchMock;
    expect(acquireSyncLock()).toBe(true);
    try {
      await expect(saveCommand("idea-wizard", { json: true })).rejects.toThrow("process.exit(1)");
      expect(JSON.parse(consoleOutput.join("\n")).code).toBe("sync_in_progress");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(existsSync(getLibraryPath())).toBe(false);
      expect(existsSync(getLockPath())).toBe(true);
    } finally {
      releaseSyncLock();
    }
  });

  it("holds the shared lock across the remote save and local publication", async () => {
    const { saveCommand } = await import("../../src/commands/save");
    const { syncCommand } = await import("../../src/commands/sync");
    const { getLibraryPath, getLockPath, readOfflineLibrary, readSyncMeta } = await import("../../src/lib/offline");
    const libraryPath = getLibraryPath();
    mkdirSync(join(FAKE_CONFIG, "jfp", "library"), { recursive: true });
    writeFileSync(libraryPath, JSON.stringify([{
      id: "existing", title: "Existing", content: "Keep this saved prompt", saved_at: "2026-01-01",
    }]));

    let finishSave!: (response: Response) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => { requestStarted = resolve; });
    const fetchMock = mock(() => {
      requestStarted();
      return new Promise<Response>((resolve) => { finishSave = resolve; });
    });
    globalThis.fetch = fetchMock;
    const saving = saveCommand("idea-wizard", { json: true });
    await started;
    expect(existsSync(getLockPath())).toBe(true);

    const originalWrite = process.stdout.write;
    let syncOutput = "";
    process.stdout.write = ((chunk: string | Uint8Array, callback?: (error?: Error | null) => void) => {
      syncOutput += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      callback?.(null);
      return true;
    }) as typeof process.stdout.write;
    try {
      await expect(syncCommand({ json: true })).rejects.toThrow("process.exit(1)");
    } finally {
      process.stdout.write = originalWrite;
      finishSave(Response.json({ id: "bookmark-idea-wizard", promptId: "idea-wizard", savedAt: "2026-01-02" }));
      await saving;
    }
    expect(JSON.parse(syncOutput).code).toBe("sync_in_progress");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readOfflineLibrary().map((prompt) => prompt.id)).toEqual(["existing", "idea-wizard"]);
    expect(readSyncMeta()?.promptCount).toBe(2);
    expect(JSON.parse(consoleOutput.join("\n")).offline_cached).toBe(true);
    expect(existsSync(getLockPath())).toBe(false);
  });

  it("repairs an absent offline cache when the account already has the prompt", async () => {
    const { saveCommand } = await import("../../src/commands/save");
    const { readOfflineLibrary, readSyncMeta, getLockPath } = await import("../../src/lib/offline");
    globalThis.fetch = mock(() => Promise.resolve(Response.json({ code: "already_saved" }, { status: 409 })));

    await saveCommand("idea-wizard", { json: true });
    await saveCommand("idea-wizard", { json: true });

    const outputs = consoleOutput.map((line) => JSON.parse(line));
    expect(outputs.every((output) => output.saved && output.already_saved && output.offline_cached)).toBe(true);
    expect(readOfflineLibrary()).toHaveLength(1);
    expect(readOfflineLibrary()[0].content).toContain("ideas");
    expect(readSyncMeta()?.promptCount).toBe(1);
    expect(existsSync(getLockPath())).toBe(false);
  });

  it("reports remote success with a recoverable warning when disk publication fails", async () => {
    const { saveCommand } = await import("../../src/commands/save");
    const { getLibraryPath, getLockPath } = await import("../../src/lib/offline");
    mkdirSync(getLibraryPath(), { recursive: true });
    globalThis.fetch = mock(() => Promise.resolve(Response.json({ id: "bookmark-idea-wizard", promptId: "idea-wizard", savedAt: "2026-01-02" })));

    await saveCommand("idea-wizard", { json: true });

    const output = JSON.parse(consoleOutput.join("\n"));
    expect(output.saved).toBe(true);
    expect(output.offline_cached).toBe(false);
    expect(output.warning).toContain("jfp sync");
    expect(existsSync(getLockPath())).toBe(false);
  });

  it.each([
    { id: "", promptId: "idea-wizard", savedAt: "2026-01-02" },
    { id: "bookmark-idea-wizard", promptId: "some-other-prompt", savedAt: "2026-01-02" },
    { id: "bookmark-idea-wizard", promptId: "idea-wizard", savedAt: "not-a-date" },
  ])("keeps the existing cache when a successful HTTP response does not confirm this save: %j", async (data) => {
    const { saveCommand } = await import("../../src/commands/save");
    const { getLibraryPath, getLockPath } = await import("../../src/lib/offline");
    const libraryPath = getLibraryPath();
    mkdirSync(join(FAKE_CONFIG, "jfp", "library"), { recursive: true });
    const existing = JSON.stringify([{ id: "existing", title: "Existing", content: "Preserve me", saved_at: "2026-01-01" }]);
    writeFileSync(libraryPath, existing);
    globalThis.fetch = mock(() => Promise.resolve(Response.json(data)));

    await expect(saveCommand("idea-wizard", { json: true })).rejects.toThrow("process.exit(1)");

    expect(JSON.parse(consoleOutput.join("\n")).code).toBe("save_failed");
    expect(readFileSync(libraryPath, "utf8")).toBe(existing);
    expect(existsSync(getLockPath())).toBe(false);
  });

  it("releases its lock after a network failure so a retry can save", async () => {
    const { saveCommand } = await import("../../src/commands/save");
    const { getLockPath, readOfflineLibrary } = await import("../../src/lib/offline");
    globalThis.fetch = mock(() => Promise.reject(new Error("Network unreachable")));
    await expect(saveCommand("idea-wizard", { json: true })).rejects.toThrow("process.exit(1)");
    expect(existsSync(getLockPath())).toBe(false);

    globalThis.fetch = mock(() => Promise.resolve(Response.json({ id: "bookmark-idea-wizard", promptId: "idea-wizard", savedAt: "2026-01-02" })));
    await saveCommand("idea-wizard", { json: true });
    expect(readOfflineLibrary().map((prompt) => prompt.id)).toEqual(["idea-wizard"]);
    expect(existsSync(getLockPath())).toBe(false);
  });
});

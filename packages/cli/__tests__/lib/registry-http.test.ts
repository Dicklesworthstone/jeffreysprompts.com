/**
 * Registry ETag/Caching tests with REAL HTTP server
 *
 * These tests spin up an actual HTTP server to verify:
 * 1. ETag validation (304 Not Modified responses)
 * 2. Cache invalidation when ETag changes
 * 3. Stale-while-revalidate pattern
 * 4. Network failure handling
 *
 * Uses Bun.serve() for a lightweight test server.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { join } from "path";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { createHash } from "node:crypto";
import { prompts } from "@jeffreysprompts/core/prompts";
import type { Server } from "bun";

// Test state
let testDir: string;
let originalJfpHome: string | undefined;
let testServer: Server | null = null;
let serverPort: number;
let requestCount = 0;
let lastRequestETag: string | null = null;

// Test payload (subset of prompts for faster tests)
const testPayload = {
  schemaVersion: 1,
  prompts: prompts.slice(0, 3),
  bundles: [],
  workflows: [],
  version: "1.0.0",
};

// Current ETag for server responses
let serverETag = "etag-v1";
let serverPayload = testPayload;
let manifestChecksum: string | null = null;
let manifestRequests = 0;

// Start a real HTTP test server
function startTestServer(): Promise<number> {
  return new Promise((resolve) => {
    testServer = Bun.serve({
      port: 0, // Let OS assign port
      fetch(req) {
        if (new URL(req.url).pathname === "/custom-manifest") {
          manifestRequests++;
          if (!manifestChecksum) return new Response(null, { status: 503 });
          return Response.json({
            schemaVersion: 1, version: serverPayload.version, checksums: { registry: manifestChecksum },
          });
        }
        requestCount++;
        const requestETag = req.headers.get("if-none-match");
        lastRequestETag = requestETag;

        // Handle ETag validation
        if (requestETag === serverETag) {
          return new Response(null, {
            status: 304,
            headers: { ETag: serverETag },
          });
        }

        // Return fresh data
        return new Response(JSON.stringify(serverPayload), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: serverETag,
          },
        });
      },
    });

    const port = testServer.port;
    resolve(port);
  });
}

function stopTestServer(): void {
  if (testServer) {
    testServer.stop(true);
    testServer = null;
  }
}

function resetServerState(): void {
  requestCount = 0;
  manifestRequests = 0;
  manifestChecksum = null;
  lastRequestETag = null;
  serverETag = "etag-v1";
  serverPayload = testPayload;
}

// Set up test environment
beforeAll(async () => {
  // Create isolated temp directory
  testDir = mkdtempSync(join(tmpdir(), "jfp-registry-http-test-"));
  originalJfpHome = process.env.JFP_HOME;
  process.env.JFP_HOME = testDir;

  // Start test server
  serverPort = await startTestServer();
});

afterAll(() => {
  // Stop server
  stopTestServer();

  // Restore env
  if (originalJfpHome === undefined) {
    delete process.env.JFP_HOME;
  } else {
    process.env.JFP_HOME = originalJfpHome;
  }

  // Cleanup temp directory
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch (e) {
    // Ignore cleanup errors
  }
});

// Dynamic import after setting JFP_HOME
const { loadRegistry, refreshRegistry } = await import("../../src/lib/registry-loader");
const configModule = await import("../../src/lib/config");

// Helper to get paths
function getCachePath(): string {
  return join(configModule.getConfigDir(), "registry.json");
}

function getMetaPath(): string {
  return join(configModule.getConfigDir(), "registry.meta.json");
}

function clearCache(): void {
  const configDir = configModule.getConfigDir();
  try {
    rmSync(configDir, { recursive: true, force: true });
  } catch {}
  mkdirSync(configDir, { recursive: true });
}

function writeCache(payload: object, meta: object): void {
  const configDir = configModule.getConfigDir();
  mkdirSync(configDir, { recursive: true });
  writeFileSync(getCachePath(), JSON.stringify(payload));
  writeFileSync(getMetaPath(), JSON.stringify(meta));
}

function readCacheMeta(): object | null {
  try {
    return JSON.parse(readFileSync(getMetaPath(), "utf-8"));
  } catch {
    return null;
  }
}

beforeEach(() => {
  clearCache();
  resetServerState();
});

describe("ETag Validation (using refreshRegistry)", () => {
  it("revalidates a fetched snapshot against its original endpoint", async () => {
    const env = { ...process.env, JFP_REGISTRY_URL: `http://localhost:${serverPort}/api/prompts` };
    expect((await refreshRegistry(env)).source).toBe("remote");
    expect(lastRequestETag).toBeNull();

    const result = await refreshRegistry(env);
    expect(lastRequestETag).toBe("etag-v1");
    expect(result.notModified).toBe(true);
    expect(result.source).toBe("cache");
    expect(result.prompts.map((p) => p.id)).toEqual(serverPayload.prompts.map((p) => p.id));
  });

  it("keeps unstamped offline caches usable and upgrades them with an unconditional request", async () => {
    const env = { ...process.env, JFP_REGISTRY_URL: `http://localhost:${serverPort}/api/prompts` };
    writeCache({ prompts: [testPayload.prompts[0]] }, {
      etag: serverETag, version: "legacy", fetchedAt: new Date().toISOString(), promptCount: 1,
    });
    expect((await loadRegistry(env, { offline: true })).prompts).toHaveLength(1);
    expect((await refreshRegistry(env)).source).toBe("remote");
    expect(lastRequestETag).toBeNull();
    expect((await refreshRegistry(env)).notModified).toBe(true);
  });

  it("switches fresh feeds without reusing another endpoint's ETag or prompts", async () => {
    const origin = `http://localhost:${serverPort}`;
    const first = { ...process.env, JFP_REGISTRY_URL: origin + "/one" };
    const second = { ...process.env, JFP_REGISTRY_URL: origin + "/two" };
    expect((await loadRegistry(first)).source).toBe("remote");
    expect((await loadRegistry(second, { offline: true })).source).toBe("bundled");
    serverPayload = { ...testPayload, prompts: testPayload.prompts.slice(1), version: "other" };
    const next = await loadRegistry(second);
    expect(next.source).toBe("remote");
    expect(lastRequestETag).toBeNull();
    expect(next.prompts.map((p) => p.id)).toEqual(serverPayload.prompts.map((p) => p.id));
    expect((await refreshRegistry(first)).source).toBe("remote");
    expect(lastRequestETag).toBeNull();
  });

  it("retains an empty published catalog offline, on 304, and after a failed refresh", async () => {
    const env = { ...process.env, JFP_REGISTRY_URL: `http://localhost:${serverPort}/empty` };
    serverPayload = { ...testPayload, prompts: [] };
    expect((await loadRegistry(env)).prompts).toEqual([]);
    expect(await loadRegistry(env, { offline: true })).toMatchObject({ source: "cache", prompts: [] });
    expect(await refreshRegistry(env)).toMatchObject({ source: "cache", prompts: [], notModified: true });
    serverETag = "bad";
    serverPayload = { ...testPayload, prompts: [{ ...testPayload.prompts[0], id: "" }] };
    expect(await refreshRegistry(env)).toMatchObject({ source: "cache", prompts: [] });
  });

  it("refetches when concurrent writers leave data and metadata from different downloads", async () => {
    const env = { ...process.env, JFP_REGISTRY_URL: `http://localhost:${serverPort}/api/prompts` };
    await refreshRegistry(env);
    const oldData = readFileSync(getCachePath());
    serverETag = "etag-v2";
    serverPayload = { ...testPayload, prompts: testPayload.prompts.slice(1) };
    await refreshRegistry(env);
    writeFileSync(getCachePath(), oldData);
    expect((await loadRegistry(env)).source).toBe("remote");
    expect(lastRequestETag).toBeNull();
  });

  it("updates cache when ETag changes", async () => {
    // Set up cache with OLD ETag
    const cachedPrompt = { ...testPayload.prompts[0], title: "Old Cached Version" };
    const payload = { prompts: [cachedPrompt], version: "1.0.0" };
    const meta = {
      version: "1.0.0",
      etag: "etag-old", // Different from serverETag
      fetchedAt: new Date(Date.now() - 7200000).toISOString(),
      promptCount: 1,
    };
    writeCache(payload, meta);

    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = `http://localhost:${serverPort}/api/prompts`;

    try {
      // Use refreshRegistry which always fetches
      const result = await refreshRegistry();

      // Should return fresh data from server
      expect(result.source).toBe("remote");

      // Cache should be updated with new ETag
      const updatedMeta = readCacheMeta() as { etag: string } | null;
      expect(updatedMeta?.etag).toBe("etag-v1");
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });
});

describe("Cache Freshness (loadRegistry)", () => {
  it("uses cache without fetch when cache is fresh", async () => {
    // Set up fresh cache (fetched just now)
    const payload = { prompts: testPayload.prompts, version: "1.0.0" };
    const meta = {
      version: "1.0.0",
      etag: "etag-v1",
      fetchedAt: new Date().toISOString(), // Just now
      promptCount: testPayload.prompts.length,
    };
    writeCache(payload, meta);

    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = `http://localhost:${serverPort}/api/prompts`;

    const initialRequestCount = requestCount;

    try {
      const result = await loadRegistry();

      // Should use cache, not make HTTP request
      expect(result.source).toBe("cache");
      // When cache is fresh, no HTTP requests are made
      expect(requestCount).toBe(initialRequestCount);
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });

  it("returns cache and triggers background refresh when stale", async () => {
    // Set up stale cache
    const payload = { prompts: testPayload.prompts, version: "1.0.0" };
    const meta = {
      version: "1.0.0",
      etag: "etag-v1",
      fetchedAt: new Date(Date.now() - 7200000).toISOString(), // 2 hours ago (stale)
      promptCount: testPayload.prompts.length,
    };
    writeCache(payload, meta);

    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = `http://localhost:${serverPort}/api/prompts`;

    try {
      const result = await loadRegistry();

      // Should return cache immediately
      expect(result.source).toBe("cache");
      expect(result.prompts.length).toBe(testPayload.prompts.length);

      // Background refresh may have started
      // (we can't easily verify this without waiting)
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });
});

describe("Network Failure Handling", () => {
  it("uses cache when server is unreachable", async () => {
    // Set up cache
    const payload = { prompts: testPayload.prompts, version: "1.0.0" };
    const meta = {
      version: "1.0.0",
      etag: "etag-v1",
      fetchedAt: new Date(Date.now() - 7200000).toISOString(), // Stale
      promptCount: testPayload.prompts.length,
    };
    writeCache(payload, meta);

    // Point to non-existent server
    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = "http://localhost:65535/api/prompts"; // Invalid port

    try {
      const result = await loadRegistry();

      // Should fall back to cache (loadRegistry returns cache immediately if available)
      expect(result.source).toBe("cache");
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });

  it("uses bundled prompts when no cache and server is unreachable", async () => {
    // No cache
    clearCache();

    // Point to non-existent server
    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = "http://localhost:65535/api/prompts";

    try {
      const result = await loadRegistry();

      // Should fall back to bundled
      expect(result.source).toBe("bundled");
      expect(result.prompts.length).toBeGreaterThan(0);
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });
});

describe("Cache File Integrity", () => {
  it("handles corrupted cache JSON gracefully", async () => {
    const configDir = configModule.getConfigDir();
    mkdirSync(configDir, { recursive: true });

    // Write corrupted JSON
    writeFileSync(getCachePath(), "{ invalid json }}}");
    writeFileSync(getMetaPath(), JSON.stringify({ version: "1.0.0", fetchedAt: new Date().toISOString() }));

    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = `http://localhost:${serverPort}/api/prompts`;

    try {
      const result = await loadRegistry();

      // Should recover and fetch from remote or use bundled
      expect(result.prompts.length).toBeGreaterThan(0);
      expect(["remote", "bundled"]).toContain(result.source);
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });

  it("handles missing meta file gracefully", async () => {
    const configDir = configModule.getConfigDir();
    mkdirSync(configDir, { recursive: true });

    // Write cache without meta
    const payload = { prompts: testPayload.prompts, version: "1.0.0" };
    writeFileSync(getCachePath(), JSON.stringify(payload));
    // No meta file

    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = `http://localhost:${serverPort}/api/prompts`;

    try {
      const result = await loadRegistry();

      // Should use cache (meta is optional for basic cache functionality)
      expect(result.prompts.length).toBeGreaterThan(0);
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });
});

describe("Request Counting (refreshRegistry)", () => {
  it("makes at least one HTTP request per refresh call", async () => {
    clearCache();
    resetServerState();

    const originalUrl = process.env.JFP_REGISTRY_URL;
    process.env.JFP_REGISTRY_URL = `http://localhost:${serverPort}/api/prompts`;

    const initialCount = requestCount;

    try {
      await refreshRegistry();

      // refreshRegistry should make at least one request
      // (may make more due to background refresh from SWR pattern)
      expect(requestCount - initialCount).toBeGreaterThanOrEqual(1);
    } finally {
      if (originalUrl === undefined) {
        delete process.env.JFP_REGISTRY_URL;
      } else {
        process.env.JFP_REGISTRY_URL = originalUrl;
      }
    }
  });
});

describe("opt-in registry integrity", () => {
  function configureVerification() {
    const origin = `http://localhost:${serverPort}`;
    writeFileSync(join(configModule.getConfigDir(), "config.json"), JSON.stringify({
      registry: { remote: origin + "/api/prompts", manifestUrl: origin + "/custom-manifest", verifyIntegrity: true },
    }));
    return { ...process.env, JFP_REGISTRY_URL: origin + "/api/prompts" };
  }

  function publishManifest() {
    manifestChecksum = "sha256:" + createHash("sha256").update(JSON.stringify(serverPayload)).digest("hex");
  }

  it("rejects a checksum-matching manifest without a release version", async () => {
    const env = configureVerification();
    serverPayload = { ...testPayload, version: "" };
    publishManifest();
    expect((await loadRegistry(env)).source).toBe("bundled");
    expect(existsSync(getCachePath())).toBe(false);
  });

  it("preserves the last usable snapshot when an unchecked feed returns only invalid prompts", async () => {
    const env = { ...process.env, JFP_REGISTRY_URL: `http://localhost:${serverPort}/api/prompts` };
    expect((await refreshRegistry(env)).source).toBe("remote");
    const previous = readFileSync(getCachePath(), "utf8");
    const previousMeta = readFileSync(getMetaPath(), "utf8");
    serverETag = "broken-release";
    serverPayload = { ...testPayload, prompts: [{ ...testPayload.prompts[0], id: "" }] };
    const result = await refreshRegistry(env);
    expect(result.source).toBe("cache");
    expect(readFileSync(getCachePath(), "utf8")).toBe(previous);
    expect(readFileSync(getMetaPath(), "utf8")).toBe(previousMeta);
  });

  it("verifies the configured manifest and reuses a matching verified cache on 304", async () => {
    const env = configureVerification();
    // Keep the original bytes available for rechecking when validation strips
    // a future publisher's extra prompt fields from the in-memory view.
    serverPayload = {
      ...testPayload,
      prompts: testPayload.prompts.map((prompt) => ({ ...prompt, futureField: "retained on disk" })),
    };
    publishManifest();
    const loaded = await loadRegistry(env);
    expect(loaded.source).toBe("remote");
    expect(loaded.prompts[0]).not.toHaveProperty("futureField");
    expect(JSON.parse(readFileSync(getCachePath(), "utf8")).prompts[0].futureField).toBe("retained on disk");
    expect((await loadRegistry(env)).source).toBe("cache");
    expect(manifestRequests).toBe(1);
    expect(readCacheMeta()).toMatchObject({ integrity: { checksum: manifestChecksum } });
    expect((await refreshRegistry(env)).notModified).toBe(true);
    expect(manifestRequests).toBe(1);
  });

  it("keeps the last good data and metadata when a new snapshot fails verification", async () => {
    const env = configureVerification();
    publishManifest();
    expect((await refreshRegistry(env)).source).toBe("remote");
    const previousData = readFileSync(getCachePath(), "utf8");
    const previousMeta = readFileSync(getMetaPath(), "utf8");
    serverPayload = { ...testPayload, prompts: testPayload.prompts.slice(1) };
    serverETag = "etag-new";
    for (const checksum of [manifestChecksum, null]) {
      manifestChecksum = checksum;
      const fallback = await refreshRegistry(env);
      expect(fallback.source).toBe("cache");
      expect(fallback.notModified).not.toBe(true);
      expect(readFileSync(getCachePath(), "utf8")).toBe(previousData);
      expect(readFileSync(getMetaPath(), "utf8")).toBe(previousMeta);
    }
  });

  it("rechecks a modified cache before using its ETag and uses bundled data if verification fails", async () => {
    const env = configureVerification();
    publishManifest();
    expect((await loadRegistry(env)).source).toBe("remote");
    writeFileSync(getCachePath(), JSON.stringify({ ...testPayload, prompts: testPayload.prompts.slice(1) }));
    manifestChecksum = null;
    expect((await loadRegistry(env)).source).toBe("bundled");
    expect(lastRequestETag).toBeNull();
  });

  it("fetches a custom registry without a manifest when verification is disabled", async () => {
    const env = { ...process.env, JFP_REGISTRY_URL: `http://localhost:${serverPort}/api/prompts` };
    expect((await loadRegistry(env)).source).toBe("remote");
    expect(manifestRequests).toBe(0);
    expect(readCacheMeta()).not.toHaveProperty("integrity");
  });
});

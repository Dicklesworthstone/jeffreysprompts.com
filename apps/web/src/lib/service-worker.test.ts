// @vitest-environment node
/** Exercise the shipped worker script with real requests/responses and cache state. */
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const origin = "https://jeffreysprompts.com";
const source = readFileSync(new FileURL("../../public/service-worker.js", import.meta.url), "utf8");
const keyFor = (input: string | Request) => new URL(typeof input === "string" ? input : input.url, origin).href;

class MemoryCache {
  readonly entries = new Map<string, Response>();
  async match(input: string | Request) { return this.entries.get(keyFor(input))?.clone(); }
  async put(input: string | Request, response: Response) { this.entries.set(keyFor(input), response.clone()); }
  async delete(input: string | Request) { return this.entries.delete(keyFor(input)); }
  async keys() { return [...this.entries.keys()].map((url) => new Request(url)); }
}

class MemoryCacheStorage {
  readonly stores = new Map<string, MemoryCache>();
  async open(name: string) {
    if (!this.stores.has(name)) this.stores.set(name, new MemoryCache());
    return this.stores.get(name)!;
  }
  async keys() { return [...this.stores.keys()]; }
  async delete(name: string) { return this.stores.delete(name); }
}

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

function registryFixture(version: string, content = "An offline prompt") {
  const registry = { schemaVersion: 1, version, prompts: [{ id: "idea-wizard", content }] };
  const manifest = {
    schemaVersion: 1, version,
    checksums: { registry: `sha256:${createHash("sha256").update(JSON.stringify(registry)).digest("hex")}` },
  };
  return { registry, manifest };
}

async function seedSnapshot(storage: MemoryCacheStorage, name: string, fixture = registryFixture("1.0.0")) {
  const cache = await storage.open(name);
  await cache.put("/registry.json", jsonResponse(fixture.registry));
  await cache.put("/registry.manifest.json", jsonResponse(fixture.manifest));
}

type WorkerEvent = {
  request?: Request;
  data?: string;
  ports?: Array<{ postMessage: (data: unknown) => void }>;
  waitUntil: (promise: Promise<unknown>) => void;
  respondWith: (promise: Promise<Response>) => void;
};

function startWorker(storage = new MemoryCacheStorage()) {
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const network = new Map<string, Response | ((options?: RequestInit) => Promise<Response>)>();
  const calls: string[] = [];
  let claimed = false;
  let skippedWaiting = false;
  runInNewContext(source, {
    self: {
      location: { origin },
      addEventListener: (type: string, handler: (event: WorkerEvent) => void) => listeners.set(type, handler),
      clients: { claim: async () => { claimed = true; } },
      skipWaiting: async () => { skippedWaiting = true; },
    },
    caches: storage,
    fetch: async (request: string | Request, options?: RequestInit) => {
      const url = keyFor(request);
      calls.push(url);
      const response = network.get(url);
      if (!response) throw new TypeError("Network is offline");
      return typeof response === "function" ? response(options) : response.clone();
    },
    crypto: webcrypto,
    Request, Response, Headers, URL, TextEncoder, Uint8Array, AbortController,
    setTimeout, clearTimeout,
  });

  function dispatch(type: string, input: Partial<WorkerEvent> = {}) {
    const lifetimes: Promise<unknown>[] = [];
    let response: Promise<Response> | undefined;
    listeners.get(type)!({
      ...input,
      waitUntil: (promise) => lifetimes.push(promise),
      respondWith: (promise) => { response = promise; },
    });
    return { response, done: Promise.all(lifetimes), lifetimes };
  }

  return {
    storage, calls, dispatch,
    get claimed() { return claimed; },
    get skippedWaiting() { return skippedWaiting; },
    online(path: string, response: Response | ((options?: RequestInit) => Promise<Response>)) { network.set(keyFor(path), response); },
    offline() { network.clear(); },
    fetch(path: string, navigate = false, headers?: HeadersInit) {
      const request = new Request(keyFor(path), { headers });
      if (navigate) Object.defineProperty(request, "mode", { value: "navigate" });
      return dispatch("fetch", { request });
    },
  };
}

describe("public service worker", () => {
  it("serves the complete cached registry when the public API is offline", async () => {
    const worker = startWorker();
    const fixture = registryFixture("1.0.0");
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0", fixture);
    const event = worker.fetch("/api/prompts");
    const response = await event.response!;
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Offline-Fallback")).toBe("true");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(fixture.registry);
    await event.done;
  });

  it("never substitutes a full registry for filtered, minimal, or unrelated API responses", async () => {
    const worker = startWorker();
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0");
    const stale = await worker.storage.open("jfp-static-v1");
    for (const path of [
      "/api/prompts?category=testing", "/api/prompts?minimal=true", "/api/prompts/idea-wizard",
      "/api/prompts-private", "/api/share/mine", "/api/admin/users", "/api/private.png",
      "/_next/image?url=%2Fprivate.png&w=640&q=75",
    ]) {
      await stale.put(path, jsonResponse({ private: "old cached value" }));
      expect(worker.fetch(path).response, path).toBeUndefined();
    }
    expect(worker.calls).toEqual([]);
  });

  it("keeps private pages network-only, including localized share and account pages", async () => {
    const worker = startWorker();
    for (const path of ["/share/secret", "/fr/share/secret", "/admin", "/de/admin/users", "/settings", "/ja/settings/shared", "/appeals/private"]) {
      expect(worker.fetch(path, true).response, path).toBeUndefined();
    }
    expect(worker.fetch("/", true, { Authorization: "Bearer private" }).response).toBeUndefined();
    expect(worker.fetch("https://other.example/registry.json").response).toBeUndefined();
    expect(worker.dispatch("fetch", {
      request: new Request(keyFor("/api/prompts"), { cache: "no-store" }),
    }).response).toBeUndefined();
  });

  it.each(["private, max-age=60", "no-store"]) ("does not retain public-route responses with Cache-Control: %s", async (control) => {
    const worker = startWorker();
    const cache = await worker.storage.open("jfp-static-v5");
    await cache.put("/prompts/idea-wizard", new Response("old public version"));
    worker.online("/prompts/idea-wizard", new Response("personal response", {
      headers: { "Cache-Control": control, "Content-Type": "text/html" },
    }));
    expect(await (await worker.fetch("/prompts/idea-wizard", true).response!).text()).toBe("personal response");
    expect(await cache.match("/prompts/idea-wizard")).toBeUndefined();
    worker.offline();
    expect((await worker.fetch("/prompts/idea-wizard", true).response!).status).toBe(503);
  });

  it("does not store responses that vary by cookie or authorization", async () => {
    const worker = startWorker();
    for (const vary of ["Cookie", "Accept-Encoding, Authorization", "*"]) {
      worker.online("/", new Response("personalized", { headers: { Vary: vary } }));
      await worker.fetch("/", true).response;
      const cache = await worker.storage.open("jfp-static-v5");
      expect(await cache.match("/")).toBeUndefined();
    }
  });

  it("does not retain a public-route response redirected to a private page", async () => {
    const worker = startWorker();
    const cache = await worker.storage.open("jfp-static-v5");
    await cache.put("/prompts/idea-wizard", new Response("previous public content"));
    const redirected = new Response("sign-in page", { headers: { "Content-Type": "text/html" } });
    Object.defineProperty(redirected, "url", { value: keyFor("/settings") });
    worker.online("/prompts/idea-wizard", async () => redirected);
    expect(await (await worker.fetch("/prompts/idea-wizard", true).response!).text()).toBe("sign-in page");
    expect(await cache.match("/prompts/idea-wizard")).toBeUndefined();
  });

  it("keeps cached public pages available during network errors and server failures", async () => {
    const worker = startWorker();
    worker.online("/fr/bundles/getting-started", new Response("public bundle", { headers: { "Content-Type": "text/html" } }));
    await worker.fetch("/fr/bundles/getting-started", true).response;
    worker.online("/fr/bundles/getting-started", new Response("server failed", { status: 503 }));
    expect(await (await worker.fetch("/fr/bundles/getting-started", true).response!).text()).toBe("public bundle");
    worker.offline();
    expect(await (await worker.fetch("/fr/bundles/getting-started", true).response!).text()).toBe("public bundle");
  });

  it("does not hide authorization or not-found responses with an offline fallback", async () => {
    const worker = startWorker();
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0");
    for (const status of [401, 403, 404]) {
      worker.online("/api/prompts", new Response("unavailable", { status }));
      const event = worker.fetch("/api/prompts");
      expect((await event.response!).status).toBe(status);
      await event.done;
    }
  });

  it("bounds a stalled registry body and accepts the next healthy refresh", async () => {
    const storage = new MemoryCacheStorage();
    const old = registryFixture("1.0.0");
    const next = registryFixture("2.0.0");
    await seedSnapshot(storage, "jfp-registry-1.0.0", old);
    let signal: AbortSignal | null | undefined;
    vi.useFakeTimers();
    try {
      const stalled = startWorker(storage);
      stalled.online("/registry.manifest.json", jsonResponse(next.manifest));
      stalled.online("/registry.json", async (options) => {
        signal = options?.signal;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
            signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
          },
        }));
      });
      const event = stalled.fetch("/registry.json");
      expect(await (await event.response!).json()).toEqual(old.registry);
      await vi.advanceTimersByTimeAsync(5001);
      expect(signal?.aborted).toBe(true);
      await event.done;

      stalled.online("/registry.json", jsonResponse(next.registry));
      await stalled.fetch("/registry.json").done;
      const refreshed = stalled.fetch("/registry.json");
      expect(await (await refreshed.response!).json()).toEqual(next.registry);
      await refreshed.done;
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a cached snapshot before revalidation and keeps background work alive", async () => {
    const worker = startWorker();
    const old = registryFixture("1.0.0", "old prompt");
    const updated = registryFixture("1.0.0", "updated without a version bump");
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0", old);
    let finishRegistry!: (response: Response) => void;
    let finishManifest!: (response: Response) => void;
    worker.online("/registry.json", () => new Promise((resolve) => { finishRegistry = resolve; }));
    worker.online("/registry.manifest.json", () => new Promise((resolve) => { finishManifest = resolve; }));
    const event = worker.fetch("/registry.json");
    expect(await (await event.response!).json()).toEqual(old.registry);
    expect(event.lifetimes).toHaveLength(1);
    finishRegistry(jsonResponse(updated.registry));
    finishManifest(jsonResponse(updated.manifest));
    await event.done;
    worker.offline();
    const next = worker.fetch("/registry.json");
    expect(await (await next.response!).json()).toEqual(updated.registry);
    await next.done;
    expect((await worker.storage.keys()).filter((name) => name.startsWith("jfp-registry-"))).toHaveLength(2);
    await worker.dispatch("activate").done;
    expect((await worker.storage.keys()).filter((name) => name.startsWith("jfp-registry-"))).toHaveLength(2);
    const restarted = startWorker(worker.storage);
    const offline = restarted.fetch("/api/prompts");
    expect(await (await offline.response!).json()).toEqual(updated.registry);
    await offline.done;
  });

  it.each(["missing-registry", "missing-checksum", "checksum-mismatch", "version-mismatch"]) ("preserves a working snapshot when an update has %s", async (failure) => {
    const worker = startWorker();
    const old = registryFixture("1.0.0", "working offline prompt");
    const updated = registryFixture("2.0.0", "new prompt");
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0", old);
    worker.online("/registry.manifest.json", jsonResponse(failure === "missing-checksum"
      ? { schemaVersion: 1, version: updated.manifest.version }
      : updated.manifest));
    if (failure !== "missing-registry") {
      const registry = failure === "checksum-mismatch"
        ? { ...updated.registry, prompts: [{ id: "corrupt", content: "corrupt content" }] }
        : failure === "version-mismatch" ? { ...updated.registry, version: "different-version" }
        : updated.registry;
      worker.online("/registry.json", jsonResponse(registry));
    }
    await worker.dispatch("install").done;
    await worker.dispatch("activate").done;
    expect(worker.claimed).toBe(true);
    expect(await worker.storage.keys()).toContain("jfp-registry-1.0.0");
    worker.offline();
    const event = worker.fetch("/api/prompts");
    expect(await (await event.response!).json()).toEqual(old.registry);
    await event.done;
  });

  it("bounds successful registry refreshes even when the worker script does not change", async () => {
    const worker = startWorker();
    for (let revision = 1; revision <= 4; revision++) {
      const fixture = registryFixture("1.0.0", `revision ${revision}`);
      worker.online("/registry.json", jsonResponse(fixture.registry));
      worker.online("/registry.manifest.json", jsonResponse(fixture.manifest));
      const event = worker.fetch("/registry.json");
      await event.response;
      await event.done;
      expect((await worker.storage.keys()).filter((name) => name.startsWith("jfp-registry-"))).toHaveLength(Math.min(revision, 2));
    }
    const restarted = startWorker(worker.storage);
    const event = restarted.fetch("/registry.json");
    expect((await (await event.response!).json()).prompts[0].content).toBe("revision 4");
    await event.done;
  });

  it("preserves previous snapshots when writing the new manifest fails", async () => {
    const worker = startWorker();
    const old = registryFixture("1.0.0", "persisted prompt");
    const updated = registryFixture("2.0.0", "network prompt");
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0", old);
    const open = worker.storage.open.bind(worker.storage);
    worker.storage.open = async (name) => {
      const cache = await open(name);
      if (name !== "jfp-registry-1.0.0") {
        const put = cache.put.bind(cache);
        cache.put = async (request, response) => {
          if (keyFor(request).endsWith("/registry.manifest.json")) throw new Error("Quota exceeded");
          await put(request, response);
        };
      }
      return cache;
    };
    worker.online("/registry.json", jsonResponse(updated.registry));
    worker.online("/registry.manifest.json", jsonResponse(updated.manifest));
    const refresh = worker.fetch("/registry.json");
    await refresh.response;
    await refresh.done;
    expect(await worker.storage.keys()).toContain("jfp-registry-1.0.0");
    const restarted = startWorker(worker.storage);
    const event = restarted.fetch("/api/prompts");
    expect(await (await event.response!).json()).toEqual(old.registry);
    await event.done;
  });

  it("ignores incomplete new caches instead of discarding an older complete snapshot", async () => {
    const worker = startWorker();
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0");
    const partial = await worker.storage.open("jfp-registry-2.0.0");
    await partial.put("/registry.manifest.json", jsonResponse(registryFixture("2.0.0").manifest));
    await worker.dispatch("activate").done;
    expect(await worker.storage.keys()).toContain("jfp-registry-1.0.0");
    const event = worker.fetch("/registry.manifest.json");
    expect((await (await event.response!).json()).version).toBe("1.0.0");
    await event.done;
  });

  it("opens the saved reader for unvisited catalog pages after the first install", async () => {
    const worker = startWorker();
    const fixture = registryFixture("1.0.0");
    const reader = new Response("standalone reader", { headers: { "Content-Type": "text/html" } });
    worker.online("/offline.html", reader);
    worker.online("/offline-prompt-editor.js", new Response("built editor", { headers: { "Content-Type": "application/javascript; charset=utf-8" } }));
    worker.online("/registry.json", jsonResponse(fixture.registry));
    worker.online("/registry.manifest.json", jsonResponse(fixture.manifest));
    await worker.dispatch("install").done;
    worker.offline();
    expect(await (await worker.fetch("/offline-prompt-editor.js").response!).text()).toBe("built editor");
    for (const path of ["/offline.html", "/?q=idea", "/fr/prompts/idea-wizard", "/bundles", "/fr/bundles/getting-started", "/ja/workflows/", "/workflows/new-feature",
      "/swap-meet", "/fr/swap-meet/comm-2", "/zh/swap-meet/", "/contribute", "/fr/contribute/"]) {
      expect(await (await worker.fetch(path, true).response!).text()).toBe("standalone reader");
    }
    worker.online("/prompts/idea-wizard", new Response("server failed", { status: 503 }));
    expect(await (await worker.fetch("/prompts/idea-wizard", true).response!).text()).toBe("standalone reader");
    worker.online("/prompts/missing", new Response("missing", { status: 404 }));
    expect((await worker.fetch("/prompts/missing", true).response!).status).toBe(404);
    worker.online("/swap-meet/comm-2", new Response("server failed", { status: 503 }));
    expect(await (await worker.fetch("/swap-meet/comm-2", true).response!).text()).toBe("standalone reader");
    for (const status of [401, 403, 404]) {
      worker.online("/fr/swap-meet/missing", new Response("unavailable", { status }));
      expect((await worker.fetch("/fr/swap-meet/missing", true).response!).status).toBe(status);
    }
    expect(worker.fetch("/swap-meet/comm-2/private", true).response).toBeUndefined();
    expect(worker.fetch("/settings", true).response).toBeUndefined();
    const event = worker.fetch("/registry.json");
    expect(await (await event.response!).json()).toEqual(fixture.registry);
    await event.done;
  });

  it("opens My prompts in the standalone reader ahead of a cached editor shell during an outage", async () => {
    const worker = startWorker();
    const html = (body: string, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/html" } });
    worker.online("/offline.html", html("personal prompt reader"));
    await worker.dispatch("install").done;
    worker.online("/fr/contribute", html("connected editor shell"));
    const connected = worker.fetch("/fr/contribute", true);
    expect(await (await connected.response!).text()).toBe("connected editor shell");
    await connected.done;
    worker.offline();
    for (const path of ["/contribute", "/fr/contribute", "/ja/contribute/"]) {
      const event = worker.fetch(path, true);
      expect(await (await event.response!).text()).toBe("personal prompt reader");
      await event.done;
    }
    worker.online("/fr/contribute", html("temporary failure", 503));
    const failed = worker.fetch("/fr/contribute", true);
    expect(await (await failed.response!).text()).toBe("personal prompt reader");
    await failed.done;
    for (const status of [401, 403, 404]) {
      worker.online("/fr/contribute", html("unavailable", status));
      const event = worker.fetch("/fr/contribute", true);
      expect((await event.response!).status).toBe(status);
      await event.done;
    }
    expect(worker.fetch("/contribute/private", true).response).toBeUndefined();
    expect(worker.fetch("/api/personal-prompts").response).toBeUndefined();
  });

  it("retains the newly installed basket reader when upgrading an existing offline catalog", async () => {
    const worker = startWorker();
    const legacy = await worker.storage.open("jfp-static-v2");
    const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html" } });
    await legacy.put("/offline.html", html("old reader"));
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0");
    worker.online("/offline.html", html("reader with basket"));
    await worker.dispatch("install").done;
    worker.offline();
    await worker.dispatch("activate").done;
    expect(await (await worker.fetch("/fr/prompts/idea-wizard", true).response!).text()).toBe("reader with basket");
    const catalog = worker.fetch("/registry.json");
    expect((await (await catalog.response!).json()).prompts).toEqual(registryFixture("1.0.0").registry.prompts);
    await catalog.done;
  });

  it("keeps a working editor on a failed refresh and can recover after a first install misses the script", async () => {
    const worker = startWorker();
    const path = "/offline-prompt-editor.js";
    worker.online(path, new Response("wrong asset", { headers: { "Content-Type": "text/html" } }));
    await worker.dispatch("install").done;
    expect((await worker.fetch(path).response!).status).toBe(503);
    worker.online(path, new Response("editor", { headers: { "Content-Type": "text/javascript" } }));
    expect(await (await worker.fetch(path).response!).text()).toBe("editor");
    worker.online(path, new Response("failed deploy", { status: 503 }));
    await worker.dispatch("install").done;
    worker.offline();
    expect(await (await worker.fetch(path).response!).text()).toBe("editor");
  });

  it("refreshes the published community catalog after connected visits without delaying cached reader loads", async () => {
    const worker = startWorker();
    const path = "/offline-prompt-editor.js";
    const asset = (body: string) => new Response(body, { headers: { "Content-Type": "application/javascript" } });
    worker.online("/offline.html", new Response("community reader", { headers: { "Content-Type": "text/html" } }));
    worker.online(path, asset("old community catalog"));
    await worker.dispatch("install").done;
    let finish!: (response: Response) => void;
    const updated = new Promise<Response>((resolve) => { finish = resolve; });
    worker.online(path, () => updated);
    worker.online("/swap-meet", new Response("connected community page", { headers: { "Content-Type": "text/html" } }));
    const before = worker.calls.filter((url) => url === keyFor(path)).length;
    const navigation = worker.fetch("/swap-meet", true);
    expect(await (await navigation.response!).text()).toBe("connected community page");
    const reader = worker.fetch(path);
    expect(await (await reader.response!).text()).toBe("old community catalog");
    // Both requests keep the worker alive, while one network download serves them.
    expect(worker.calls.filter((url) => url === keyFor(path))).toHaveLength(before + 1);
    finish(asset("new community catalog"));
    await navigation.done;
    await reader.done;
    worker.offline();
    const offline = worker.fetch(path);
    expect(await (await offline.response!).text()).toBe("new community catalog");
    await offline.done;
  });

  it("recovers the current editor after an upgrade misses its script instead of pinning the old API", async () => {
    const worker = startWorker();
    const legacy = await worker.storage.open("jfp-static-v4");
    const path = "/offline-prompt-editor.js";
    await legacy.put(path, new Response("old workflow editor", { headers: { "Content-Type": "application/javascript" } }));
    worker.online("/offline.html", new Response("community reader", { headers: { "Content-Type": "text/html" } }));
    await worker.dispatch("install").done;
    await worker.dispatch("activate").done;
    const current = await worker.storage.open("jfp-static-v5");
    expect(await current.match(path)).toBeUndefined();
    expect(await worker.storage.keys()).not.toContain("jfp-static-v4");
    worker.online(path, new Response("community editor", { headers: { "Content-Type": "application/javascript" } }));
    expect(await (await worker.fetch(path).response!).text()).toBe("community editor");
    worker.offline();
    expect(await (await worker.fetch(path).response!).text()).toBe("community editor");
  });

  it("recovers community refreshes after an interrupted editor body without losing the working reader", async () => {
    const storage = new MemoryCacheStorage();
    const path = "/offline-prompt-editor.js";
    const headers = { "Content-Type": "application/javascript" };
    const cache = await storage.open("jfp-static-v5");
    await cache.put(path, new Response("working community catalog", { headers }));
    let signal: AbortSignal | null | undefined;
    vi.useFakeTimers();
    try {
      const worker = startWorker(storage);
      worker.online(path, async (options) => {
        signal = options?.signal;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("unfinished"));
            signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
          },
        }), { headers });
      });
      const stalled = worker.fetch(path);
      expect(await (await stalled.response!).text()).toBe("working community catalog");
      await vi.advanceTimersByTimeAsync(5001);
      expect(signal?.aborted).toBe(true);
      await stalled.done;
      worker.online(path, new Response("updated community catalog", { headers }));
      await worker.fetch(path).done;
      worker.offline();
      const recovered = worker.fetch(path);
      expect(await (await recovered.response!).text()).toBe("updated community catalog");
      await recovered.done;
    } finally {
      vi.useRealTimers();
    }
  });

  it("preloads the HTML shell's build assets before the first controlled navigation", async () => {
    const worker = startWorker();
    const fixture = registryFixture("1.0.0");
    worker.online("/registry.json", jsonResponse(fixture.registry));
    worker.online("/registry.manifest.json", jsonResponse(fixture.manifest));
    worker.online("/", new Response(`<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/css/app.css">
      <script src="/_next/static/chunks/app.js" async></script>
      <script src="https://analytics.example/tracker.js"></script>
      <link rel="preload" href="/api/private.png">
      </head><body>Prompt browser</body></html>`, { headers: { "Content-Type": "text/html" } }));
    worker.online("/_next/static/css/app.css", new Response("body { color: black; }"));
    worker.online("/_next/static/chunks/app.js", new Response("window.appReady = true;"));
    await worker.dispatch("install").done;
    expect(worker.skippedWaiting).toBe(false);
    expect(worker.calls).not.toContain("https://analytics.example/tracker.js");
    expect(worker.calls).not.toContain(keyFor("/api/private.png"));
    worker.offline();
    expect(await (await worker.fetch("/", true).response!).text()).toContain("Prompt browser");
    expect(await (await worker.fetch("/_next/static/chunks/app.js").response!).text()).toBe("window.appReady = true;");
    expect((await worker.fetch("/_next/static/css/app.css").response!).status).toBe(200);
  });

  it("migrates only public assets from the legacy cache and removes cached private pages", async () => {
    const worker = startWorker();
    const legacy = await worker.storage.open("jfp-static-v1");
    await legacy.put("/", new Response("public home", { headers: { "Content-Type": "text/html" } }));
    await legacy.put("/_next/static/chunks/app.js", new Response("public script"));
    await legacy.put("/share/secret", new Response("protected prompt", { headers: { "Content-Type": "text/html" } }));
    await legacy.put("/api/share/mine", jsonResponse({ secret: "link list" }));
    await worker.dispatch("activate").done;
    expect(await worker.storage.keys()).not.toContain("jfp-static-v1");
    const migrated = await worker.storage.open("jfp-static-v5");
    expect((await migrated.keys()).map((request) => request.url)).toEqual([
      keyFor("/"), keyFor("/_next/static/chunks/app.js"),
    ]);
    expect(await (await worker.fetch("/", true).response!).text()).toBe("public home");
  });

  it("uses a validated online registry even if cache writes fail", async () => {
    const worker = startWorker();
    const fixture = registryFixture("1.0.0");
    worker.online("/registry.json", jsonResponse(fixture.registry));
    worker.online("/registry.manifest.json", jsonResponse(fixture.manifest));
    worker.storage.open = async () => { throw new Error("Quota exceeded"); };
    const event = worker.fetch("/registry.json");
    expect(await (await event.response!).json()).toEqual(fixture.registry);
    await event.done;
  });

  it("holds message work alive and ignores getVersion requests without a reply port", async () => {
    const worker = startWorker();
    await seedSnapshot(worker.storage, "jfp-registry-1.0.0");
    await worker.dispatch("message", { data: "getVersion" }).done;
    let reply: unknown;
    await worker.dispatch("message", { data: "getVersion", ports: [{ postMessage: (data) => { reply = data; } }] }).done;
    expect(reply).toEqual({ version: "1.0.0", cacheName: "jfp-registry-1.0.0" });
    const event = worker.dispatch("message", { data: "skipWaiting" });
    expect(event.lifetimes).toHaveLength(1);
    await event.done;
    expect(worker.skippedWaiting).toBe(true);
  });
});

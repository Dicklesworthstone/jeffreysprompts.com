// Public prompt browsing stays available offline. Account, moderation, share,
// and other personalized responses must always go through the network.
const STATIC_CACHE = "jfp-static-v5";
const REGISTRY_CACHE_PREFIX = "jfp-registry-";
const REGISTRY_URL = "/registry.json";
const REGISTRY_MANIFEST_URL = "/registry.manifest.json";
const STATIC_PRECACHE = [
  "/manifest.json",
  "/icons/icon-192x192.svg",
  "/icons/icon-512x512.svg",
];
const OFFLINE_CATALOG_URL = "/offline.html";
const OFFLINE_EDITOR_URL = "/offline-prompt-editor.js";
const NETWORK_TIMEOUT_MS = 5000;

let cachedSnapshotPromise;
let refreshPromise;
let editorRefreshPromise;

async function withNetworkTimeout(operation) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  try {
    return await operation(controller.signal);
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function fetchWithTimeout(request, options = {}) {
  return withNetworkTimeout((signal) => fetch(request, { ...options, signal }));
}

function canCache(response) {
  if (!response || response.status !== 200 || response.type === "opaque") return false;
  const control = response.headers.get("Cache-Control") || "";
  const vary = response.headers.get("Vary") || "";
  return !/\b(?:private|no-store)\b/i.test(control)
    && !vary.split(",").some((value) => /^(?:\*|cookie|authorization)$/i.test(value.trim()));
}

function isStaticAsset(url) {
  return url.origin === self.location.origin && (
    url.pathname.startsWith("/_next/static/")
    || url.pathname.startsWith("/icons/")
    || (url.pathname === OFFLINE_EDITOR_URL && !url.search)
    || (url.pathname === "/manifest.json" && !url.search)
  );
}

function publicPath(pathname) {
  return pathname.replace(/^\/(?:en|es|fr|de|ja|zh)(?=\/|$)/, "") || "/";
}

function isPublicPage(url) {
  if (url.origin !== self.location.origin) return false;
  const path = publicPath(url.pathname);
  return url.pathname === OFFLINE_CATALOG_URL || /^\/contribute\/?$/.test(path) || isCatalogPath(path);
}

function isCatalogPath(path) {
  return path === "/" || /^\/(?:prompts|bundles|workflows|swap-meet)(?:\/[^/]+)?\/?$/.test(path);
}

// A registry revision is usable only when BOTH files agree. Including the
// content digest in the cache name also handles builds that reuse a version.
async function validateSnapshot(registryResponse, manifestResponse) {
  if (!canCache(registryResponse) || !canCache(manifestResponse)) return null;
  const registry = await registryResponse.clone().json();
  const manifest = await manifestResponse.clone().json();
  if (
    registry?.schemaVersion !== 1 || manifest?.schemaVersion !== 1
    || typeof manifest.version !== "string" || !manifest.version
    || !/^sha256:[a-f0-9]{64}$/.test(manifest.checksums?.registry || "")
    || registry.version !== manifest.version || !Array.isArray(registry.prompts)
    || !registry.prompts.every((prompt) => prompt && typeof prompt.id === "string"
      && typeof prompt.content === "string")
  ) return null;

  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(JSON.stringify(registry))
  );
  const checksum = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (manifest.checksums.registry !== `sha256:${checksum}`) return null;
  return { registry: registryResponse, manifest: manifestResponse, version: manifest.version, checksum };
}

async function readCachedSnapshot() {
  try {
    const names = (await caches.keys()).filter((name) => name.startsWith(REGISTRY_CACHE_PREFIX));
    for (const cacheName of names.reverse()) {
      try {
        const cache = await caches.open(cacheName);
        const snapshot = await validateSnapshot(
          await cache.match(REGISTRY_URL), await cache.match(REGISTRY_MANIFEST_URL)
        );
        if (snapshot) return { ...snapshot, cacheName };
      } catch { /* Ignore an incomplete or corrupt snapshot; keep looking. */ }
    }
  } catch { /* Cache storage may be unavailable. */ }
  return null;
}

function getCachedSnapshot() {
  if (!cachedSnapshotPromise) cachedSnapshotPromise = readCachedSnapshot();
  return cachedSnapshotPromise;
}

async function pruneRegistrySnapshots(currentCacheName) {
  try {
    const complete = [];
    // Cache creation order lets us retain the newest working revision and its
    // predecessor. Ignore partial caches: another worker may still be writing.
    for (const name of (await caches.keys()).reverse()) {
      if (!name.startsWith(REGISTRY_CACHE_PREFIX)) continue;
      try {
        const cache = await caches.open(name);
        if (await validateSnapshot(await cache.match(REGISTRY_URL), await cache.match(REGISTRY_MANIFEST_URL))) {
          complete.push(name);
        }
      } catch { /* Not a complete, readable snapshot. */ }
    }
    if (!complete.includes(currentCacheName)) return;
    const keep = new Set([currentCacheName, ...complete.slice(0, 2)]);
    for (const name of complete) {
      if (!keep.has(name)) await caches.delete(name);
    }
  } catch { /* Cleanup failure must never invalidate a successful refresh. */ }
}

function refreshRegistry() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      // Both bodies must finish under the same deadline. Releasing it when the
      // headers arrive leaves every later refresh waiting on a stalled stream.
      const snapshot = await withNetworkTimeout(async (signal) => {
        const [registry, manifest] = await Promise.all([REGISTRY_URL, REGISTRY_MANIFEST_URL].map((url) =>
          fetch(url, { signal, cache: "no-store", credentials: "omit" })
        ));
        const result = await validateSnapshot(registry, manifest);
        if (!result) throw new Error("Unusable registry snapshot");
        return result;
      });
      const cacheName = `${REGISTRY_CACHE_PREFIX}${encodeURIComponent(snapshot.version)}-${snapshot.checksum}`;
      try {
        const cache = await caches.open(cacheName);
        await cache.put(REGISTRY_URL, snapshot.registry.clone());
        // Write the manifest last: it marks a complete snapshot.
        await cache.put(REGISTRY_MANIFEST_URL, snapshot.manifest.clone());
        snapshot.cacheName = cacheName;
      } catch { /* Quota/storage errors must not hide a valid network response. */ }
      cachedSnapshotPromise = Promise.resolve(snapshot);
      if (snapshot.cacheName) await pruneRegistrySnapshots(snapshot.cacheName);
      return snapshot;
    } catch {
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

async function cachePublicResponse(request, response) {
  try {
    const cache = await caches.open(STATIC_CACHE);
    if (canCache(response)) await cache.put(request, response.clone());
    else await cache.delete(request);
  } catch { /* Browsing still works when storage is full or disabled. */ }
}

async function matchPublicResponse(request) {
  try {
    const cache = await caches.open(STATIC_CACHE);
    const response = await cache.match(request);
    return canCache(response) ? response : null;
  } catch {
    return null;
  }
}

async function cacheFirstAsset(request) {
  const cached = await matchPublicResponse(request);
  if (cached) return cached;
  const response = await fetchWithTimeout(request);
  await cachePublicResponse(request,
    !response.url || isStaticAsset(new URL(response.url)) ? response : null);
  return response;
}

async function precacheShell() {
  await Promise.allSettled(STATIC_PRECACHE.map((url) => cacheFirstAsset(url)));
  const response = await fetchWithTimeout("/", { credentials: "omit" });
  if (!canCache(response) || !response.headers.get("Content-Type")?.includes("text/html")) return;
  if (response.url && !isPublicPage(new URL(response.url))) return;
  await cachePublicResponse("/", response);

  // The first page's scripts usually load before this worker controls the page.
  // Cache those same-origin build assets now so the first offline revisit boots.
  const html = await response.text();
  const assets = new Set();
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/gi) || []) {
    const source = tag.match(/\b(?:src|href)\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!source) continue;
    const url = new URL(source.replace(/&amp;/g, "&"), self.location.origin);
    if (isStaticAsset(url)) assets.add(url.href);
    if (assets.size >= 64) break;
  }
  await Promise.allSettled(Array.from(assets, (url) => cacheFirstAsset(url)));
}

function offlineResponse(json = false) {
  return new Response(json
    ? JSON.stringify({ error: "offline", message: "No cached registry available" })
    : "Offline", {
    status: 503,
    headers: { "Content-Type": json ? "application/json" : "text/plain; charset=utf-8" },
  });
}

function registryFallback(snapshot) {
  if (!snapshot) return offlineResponse(true);
  // Fetch has already decoded the body; do not copy the CDN's content-encoding,
  // content-length or ETag onto a synthesized API response.
  return new Response(snapshot.registry.clone().body, { headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Offline-Fallback": "true",
  } });
}

async function promptApiResponse(request) {
  try {
    const response = await fetchWithTimeout(request);
    if (response.status < 500) return response;
    const snapshot = await getCachedSnapshot();
    return snapshot ? registryFallback(snapshot) : response;
  } catch {
    return registryFallback(await getCachedSnapshot());
  }
}

// The reader is a single public document, so a first offline visit to a prompt
// needs neither a previously visited detail page nor a lazy-loaded Next chunk.
async function precacheCatalogReader() {
  const response = await fetchWithTimeout(OFFLINE_CATALOG_URL, { cache: "reload", credentials: "omit" });
  if (response.url && response.url !== new URL(OFFLINE_CATALOG_URL, self.location.origin).href) return;
  if (!response.headers.get("Content-Type")?.includes("text/html")) return;
  await cachePublicResponse(OFFLINE_CATALOG_URL, response);
}

async function loadPromptEditor(refresh = false) {
  const expected = new URL(OFFLINE_EDITOR_URL, self.location.origin).href;
  const isEditor = (response) => response?.status === 200 && (!response.url || response.url === expected)
    && /^(?:text|application)\/javascript(?:\s*;|$)/i.test(response.headers.get("Content-Type") || "");
  const cached = await matchPublicResponse(OFFLINE_EDITOR_URL);
  if (!refresh && isEditor(cached)) return cached;
  if (!editorRefreshPromise) {
    editorRefreshPromise = (async () => {
      try {
        const response = await withNetworkTimeout(async (signal) => {
          const response = await fetch(OFFLINE_EDITOR_URL, { signal, cache: "reload", credentials: "omit" });
          if (!isEditor(response)) return null;
          // Keep the deadline through the body read so one interrupted download
          // cannot leave every future refresh waiting on the shared promise.
          await response.clone().arrayBuffer();
          return response;
        });
        if (response) {
          await cachePublicResponse(OFFLINE_EDITOR_URL, response);
          return response;
        }
      } catch { /* A failed refresh can still use the previous editor. */ }
      return null;
    })().finally(() => { editorRefreshPromise = null; });
  }
  const response = await editorRefreshPromise;
  // Concurrent navigations and reader loads share a download, not its body.
  return response ? response.clone() : isEditor(cached) ? cached : offlineResponse();
}

async function publicNavigation(request, url) {
  let serverFailure;
  try {
    const response = await fetchWithTimeout(request);
    if (response.status < 500) {
      await cachePublicResponse(request,
        !response.url || isPublicPage(new URL(response.url)) ? response : null);
      return response;
    }
    serverFailure = response;
  } catch { /* Try the saved page and catalog below. */ }

  const path = publicPath(url.pathname);
  // My prompts is local data. Its standalone reader must not depend on a
  // previously cached Next page having every lazy editor chunk available.
  if (/^\/contribute\/?$/.test(path)) {
    const reader = await matchPublicResponse(OFFLINE_CATALOG_URL);
    if (reader) return reader;
  }
  const cached = await matchPublicResponse(request);
  if (cached) return cached;
  if (url.pathname === OFFLINE_CATALOG_URL) return serverFailure || offlineResponse();
  if (isCatalogPath(path)) {
    const reader = await matchPublicResponse(OFFLINE_CATALOG_URL);
    if (reader) return reader;
  }
  if (serverFailure) return serverFailure;
  const locale = url.pathname.match(/^\/(en|es|fr|de|ja|zh)(?=\/|$)/)?.[1];
  return (locale && await matchPublicResponse(`/${locale}`))
    || await matchPublicResponse("/")
    || offlineResponse();
}

// ---------------------------------------------------------------------------
// Lifecycle events
// ---------------------------------------------------------------------------

self.addEventListener("install", (event) => {
  event.waitUntil(Promise.allSettled([refreshRegistry(), precacheShell(), precacheCatalogReader(), loadPromptEditor(true)]));
  // Existing pages activate an update only when the user chooses Reload.
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // A waiting worker may have installed before the active worker refreshed.
    // Select from storage again; don't purge newer data using an old selection.
    cachedSnapshotPromise = readCachedSnapshot();
    await cachedSnapshotPromise;
    try {
      for (const name of await caches.keys()) {
        if (name.startsWith("jfp-static-") && name !== STATIC_CACHE) {
          // Preserve public offline assets from the old worker, but discard its
          // cached private pages and APIs. Never consult old caches on requests.
          const oldCache = await caches.open(name);
          for (const request of await oldCache.keys()) {
            const url = new URL(request.url);
            const response = await oldCache.match(request);
            // The unhashed editor API changes with the reader. Migrating an old
            // bundle after a failed install would pin it forever in this cache.
            // Leave it absent so the next request can recover the current asset.
            if (url.pathname !== OFFLINE_EDITOR_URL && canCache(response) && (isStaticAsset(url)
              || (isPublicPage(url) && response.headers.get("Content-Type")?.includes("text/html")))) {
              if (!await matchPublicResponse(request)) await cachePublicResponse(request, response);
            }
          }
          await caches.delete(name);
        }
      }
    } catch { /* Cleanup is optional; never lose the working offline snapshot. */ }
    await self.clients.claim();
  })());
});

// ---------------------------------------------------------------------------
// Fetch strategies
// ---------------------------------------------------------------------------

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin
    || request.cache === "no-store" || request.headers.has("Authorization")) return;

  // Only the full public registry has the same shape as registry.json.
  // Filtered/minimal requests and all other APIs remain network-only.
  if (url.pathname === "/api/prompts" && !url.search) {
    event.respondWith(promptApiResponse(request));
    event.waitUntil(refreshRegistry());
    return;
  }

  if ((url.pathname === REGISTRY_URL || url.pathname === REGISTRY_MANIFEST_URL) && !url.search) {
    const refresh = refreshRegistry();
    event.waitUntil(refresh);
    event.respondWith((async () => {
      const snapshot = await getCachedSnapshot() || await refresh;
      if (!snapshot) return offlineResponse(true);
      return (url.pathname === REGISTRY_URL ? snapshot.registry : snapshot.manifest).clone();
    })());
    return;
  }

  if (url.pathname === OFFLINE_EDITOR_URL && !url.search) {
    event.respondWith(loadPromptEditor());
    event.waitUntil(loadPromptEditor(true));
  } else if (isStaticAsset(url)) {
    event.respondWith(cacheFirstAsset(request).catch(() => offlineResponse()));
  } else if (request.mode === "navigate" && isPublicPage(url)) {
    event.respondWith(publicNavigation(request, url));
    // Community templates are part of this public helper. Refresh them after
    // connected visits even when a content update did not change the worker.
    // Cached navigation never waits for this background request.
    event.waitUntil(loadPromptEditor(true));
  }
});

// ---------------------------------------------------------------------------
// Message channel
// ---------------------------------------------------------------------------

self.addEventListener("message", (event) => {
  if (event.data === "skipWaiting") {
    event.waitUntil(self.skipWaiting());
  }

  if (event.data === "getVersion" && event.ports?.[0]) {
    event.waitUntil(getCachedSnapshot().then((snapshot) => {
      event.ports[0].postMessage({ version: snapshot?.version || "unknown", cacheName: snapshot?.cacheName || null });
    }));
  }
});

import { z } from "zod";
import { PromptSchema } from "@jeffreysprompts/core/prompts";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";

// The browser consumes the prompt portion of the public registry. Bundle and
// workflow pages have their own data sources; do not trust derived API facets.
const CatalogSchema = z.object({
  schemaVersion: z.literal(1),
  version: z.string().min(1),
  generatedAt: z.iso.datetime({ offset: true }),
  prompts: z.array(PromptSchema),
  meta: z.object({ promptCount: z.number().int().nonnegative() }),
});

export const REGISTRY_TIMEOUT_MS = 8_000;
export const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;

export interface RegistryCatalog {
  version: string;
  prompts: Prompt[];
  source: "api" | "offline";
}

function validateCatalog(value: unknown): Omit<RegistryCatalog, "source"> {
  const catalog = CatalogSchema.parse(value);
  if (catalog.meta.promptCount !== catalog.prompts.length) {
    throw new Error("Incomplete prompt registry");
  }
  const ids = new Set(catalog.prompts.map((prompt) => prompt.id));
  if (ids.size !== catalog.prompts.length) {
    throw new Error("Duplicate prompt IDs in registry");
  }
  return { version: catalog.version, prompts: catalog.prompts };
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const size = Number(response.headers.get("Content-Length"));
  if (size > MAX_REGISTRY_BYTES) {
    await response.body?.cancel();
    throw new Error("Prompt registry is too large");
  }
  if (!response.body) throw new Error("Empty prompt registry response");

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  let complete = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REGISTRY_BYTES) throw new Error("Prompt registry is too large");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    complete = true;
    return JSON.parse(chunks.join(""));
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

async function fetchCatalog(url: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Registry request timed out", "TimeoutError"));
  }, REGISTRY_TIMEOUT_MS);

  let rejectOnAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
  });

  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(url, {
          signal: controller.signal,
          cache: "no-cache",
          credentials: "omit",
          headers: { Accept: "application/json" },
        });
        if (controller.signal.aborted || !response.ok) {
          await response.body?.cancel();
          controller.signal.throwIfAborted();
          throw new Error(`Registry request failed (${response.status})`);
        }
        return {
          ...validateCatalog(await readJson(response, controller.signal)),
          offlineFallback: response.headers.get("X-Offline-Fallback") === "true",
        };
      })(),
      aborted,
    ]);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    if (rejectOnAbort) controller.signal.removeEventListener("abort", rejectOnAbort);
  }
}

/** Refresh public data; the service worker owns persistence and cache integrity. */
export async function fetchRegistry(signal?: AbortSignal): Promise<RegistryCatalog> {
  try {
    const { offlineFallback, ...catalog } = await fetchCatalog("/api/prompts", signal);
    return { ...catalog, source: offlineFallback ? "offline" : "api" };
  } catch {
    // An unmount/caller cancellation must not launch another request.
    signal?.throwIfAborted();
    const catalog = await fetchCatalog("/registry.json", signal);
    return { version: catalog.version, prompts: catalog.prompts, source: "offline" };
  }
}

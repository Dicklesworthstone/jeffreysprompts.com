import { z } from "zod";
import { PromptSchema, workflowDefinitionSchema } from "@jeffreysprompts/core/prompts";
import { bundles as embeddedBundles, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { workflows as embeddedWorkflows, type Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";

const BundleSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().min(1),
  description: z.string(),
  version: z.string().min(1),
  updatedAt: z.string(),
  promptIds: z.array(z.string().min(1)).min(1),
  workflow: z.string().optional(),
  whenToUse: z.array(z.string()).optional(),
  author: z.string(),
  featured: z.boolean().optional(),
  icon: z.enum(["sparkles", "rocket", "code", "file-text", "brain", "zap", "package", "star"]).optional(),
});

// Validate the entire catalog before publishing its prompts and collections together.
const CatalogSchema = z.object({
  schemaVersion: z.literal(1),
  version: z.string().min(1),
  generatedAt: z.iso.datetime({ offset: true }),
  prompts: z.array(PromptSchema),
  bundles: z.array(BundleSchema).optional(),
  workflows: z.array(workflowDefinitionSchema).optional(),
  meta: z.object({
    promptCount: z.number().int().nonnegative(),
    bundleCount: z.number().int().nonnegative().optional(),
    workflowCount: z.number().int().nonnegative().optional(),
  }),
});

export const REGISTRY_TIMEOUT_MS = 8_000;
export const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;

export interface RegistryCatalog {
  version: string;
  prompts: Prompt[];
  bundles: Bundle[];
  workflows: Workflow[];
  source: "api" | "offline";
}

function validateCatalog(value: unknown): Omit<RegistryCatalog, "source"> {
  const catalog = CatalogSchema.parse(value);
  for (const [name, entries, count] of [
    ["prompt", catalog.prompts, catalog.meta.promptCount],
    ["bundle", catalog.bundles, catalog.meta.bundleCount],
    ["workflow", catalog.workflows, catalog.meta.workflowCount],
  ] as const) {
    if (count !== undefined && count !== entries?.length) {
      throw new Error(`Incomplete ${name} registry`);
    }
    if (entries && new Set(entries.map((entry) => entry.id)).size !== entries.length) {
      throw new Error(`Duplicate ${name} IDs in registry`);
    }
  }

  const promptIds = new Set(catalog.prompts.map((prompt) => prompt.id));
  // Older snapshots omitted collections. Only reuse compatible embedded definitions
  // for omitted fields; explicit empty arrays withdraw every published collection.
  return {
    version: catalog.version,
    prompts: catalog.prompts,
    bundles: catalog.bundles ?? embeddedBundles.filter((bundle) => bundle.promptIds.every((id) => promptIds.has(id))),
    workflows: catalog.workflows ?? embeddedWorkflows.filter((workflow) => workflow.steps.every((step) => promptIds.has(step.promptId))),
  };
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
    const { offlineFallback: _offlineFallback, ...catalog } = await fetchCatalog("/registry.json", signal);
    return { ...catalog, source: "offline" };
  }
}

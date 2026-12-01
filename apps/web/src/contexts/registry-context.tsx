"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { prompts as embeddedPrompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles as embeddedBundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows as embeddedWorkflows } from "@jeffreysprompts/core/prompts/workflows";
import { buildScorerIndex } from "@jeffreysprompts/core/search";
import { fetchRegistry, type RegistryCatalog } from "@/lib/registry-client";

function buildSnapshot(
  catalog: Pick<RegistryCatalog, "prompts" | "bundles" | "workflows">,
  source: RegistryCatalog["source"] | "embedded",
  version: string | null
) {
  const { prompts, bundles, workflows } = catalog;
  return {
    prompts,
    bundles,
    workflows,
    bundlesMap: new Map(bundles.map((bundle) => [bundle.id, bundle])),
    workflowsMap: new Map(workflows.map((workflow) => [workflow.id, workflow])),
    source,
    version,
    categories: [...new Set(prompts.map((prompt) => prompt.category))].sort(),
    tags: [...new Set(prompts.flatMap((prompt) => prompt.tags))].sort(),
    featuredPrompts: prompts.filter((prompt) => prompt.featured),
    promptsMap: new Map(prompts.map((prompt) => [prompt.id, prompt])),
    scorerIndex: buildScorerIndex(prompts),
  };
}

const embeddedSnapshot = buildSnapshot({
  prompts: embeddedPrompts,
  bundles: embeddedBundles,
  workflows: embeddedWorkflows,
}, "embedded", null);
interface RegistryContextValue extends ReturnType<typeof buildSnapshot> {
  refreshing: boolean;
  initialized: boolean;
  refresh: () => Promise<void>;
}

// Embedded data is also useful to independently rendered consumers. The app's
// provider replaces all discovery/search/lookup data together after validation.
const RegistryContext = createContext<RegistryContextValue>({
  ...embeddedSnapshot,
  refreshing: false,
  initialized: true,
  refresh: async () => {},
});

export function RegistryProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState(embeddedSnapshot);
  const [refreshing, setRefreshing] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const activeRequest = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);
  const reconnectPending = useRef(false);

  const refresh = useCallback(function refreshCatalog(): Promise<void> {
    // One request for the whole app, including simultaneous online/manual refreshes.
    if (activeRequest.current) return activeRequest.current.promise;
    const controller = new AbortController();
    let receivedLiveCatalog = false;
    setRefreshing(true);
    const promise = (async () => {
      try {
        const catalog = await fetchRegistry(controller.signal);
        const next = buildSnapshot(catalog, catalog.source, catalog.version);
        if (!controller.signal.aborted) {
          receivedLiveCatalog = catalog.source === "api";
          setSnapshot((current) => {
            // A cached fallback may predate data already loaded in this tab.
            // Only the canonical API can replace an accepted live snapshot.
            if (current.source === "api" && catalog.source === "offline") return current;
            return next;
          });
        }
      } catch {
        // Keep the last usable catalog (or embedded first render) on any failure.
      } finally {
        if (activeRequest.current?.controller === controller) {
          activeRequest.current = null;
          const retry = reconnectPending.current && !receivedLiveCatalog;
          reconnectPending.current = false;
          if (retry && !controller.signal.aborted) {
            // Connectivity can return while a stale offline fallback is still
            // loading. Give the API one new attempt after that request settles.
            void refreshCatalog();
          } else {
            setInitialized(true);
            setRefreshing(false);
          }
        }
      }
    })();
    activeRequest.current = { controller, promise };
    return promise;
  }, []);

  useEffect(() => {
    void refresh();
    const onOnline = () => {
      if (activeRequest.current) reconnectPending.current = true;
      else void refresh();
    };
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("online", onOnline);
      const request = activeRequest.current;
      activeRequest.current = null;
      reconnectPending.current = false;
      request?.controller.abort();
    };
  }, [refresh]);

  const value = useMemo(() => ({ ...snapshot, refreshing, initialized, refresh }), [snapshot, refreshing, initialized, refresh]);
  return <RegistryContext.Provider value={value}>{children}</RegistryContext.Provider>;
}

export function useRegistry() {
  return useContext(RegistryContext);
}

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prompts as embeddedPrompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles as embeddedBundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows as embeddedWorkflows } from "@jeffreysprompts/core/prompts/workflows";
import { searchPrompts } from "@jeffreysprompts/core/search/engine";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { BasketProvider } from "@/contexts/basket-context";
import { BasketSidebar } from "@/components/BasketSidebar";
import { SpotlightSearch } from "@/components/SpotlightSearch";
import { ToastProvider } from "@/components/ui/toast";
import { RegistryProvider, useRegistry } from "./registry-context";
import { buildSpotlightDestinations, searchSpotlight } from "@/lib/spotlight-catalog";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const freshPrompt: Prompt = {
  ...embeddedPrompts[0],
  id: "quasarlattice-blueprint",
  title: "Quasarlattice Blueprint",
  category: "debugging",
  tags: ["new-catalog"],
  featured: false,
  content: "The complete fresh prompt content from the current public registry.",
};

function payload(prompts = [freshPrompt], version = "2.0.0") {
  return {
    schemaVersion: 1, version, generatedAt: "2026-01-01T00:00:00.000Z", prompts,
    // Derived metadata is deliberately stale: consumers must use actual prompts.
    meta: { promptCount: prompts.length, categories: ["ideation"], tags: ["old"] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("shared browser registry", () => {
  it("renders embedded data first and replaces facets, scorer, and lookup together", async () => {
    const request = deferred<Response>();
    const fetch = vi.fn().mockReturnValue(request.promise);
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });

    expect(result.current.source).toBe("embedded");
    expect(result.current.prompts).toBe(embeddedPrompts);
    expect(searchPrompts("quasarlattice", result.current)).toEqual([]);
    // Repeated consumers and online events share the pending request.
    act(() => { void result.current.refresh(); window.dispatchEvent(new Event("online")); });
    expect(fetch).toHaveBeenCalledOnce();

    await act(async () => { request.resolve(Response.json(payload())); });

    await waitFor(() => expect(result.current.source).toBe("api"));
    expect(result.current.refreshing).toBe(false);
    expect(result.current.categories).toEqual(["debugging"]);
    expect(result.current.tags).toEqual(["new-catalog"]);
    expect(result.current.promptsMap.get(freshPrompt.id)).toEqual(freshPrompt);
    expect(result.current.promptsMap.has(embeddedPrompts[0].id)).toBe(false);
    expect(searchPrompts("quasarlattice", result.current).map((entry) => entry.prompt)).toEqual([freshPrompt]);
    expect(fetch).toHaveBeenCalledOnce();
  });


  it("refreshes collection definitions atomically and respects explicit withdrawals", async () => {
    const bundle = { ...embeddedBundles[0], id: "live-bundle", promptIds: [freshPrompt.id] };
    const workflow = {
      ...embeddedWorkflows[0], id: "live-workflow",
      steps: [
        { id: "first", promptId: freshPrompt.id, note: "Start here" },
        { id: "again", promptId: freshPrompt.id, note: "Review the result" },
      ],
    };
    const updatedWorkflow = { ...workflow, steps: [...workflow.steps].reverse() };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ ...payload(), bundles: [bundle], workflows: [workflow] }))
      .mockResolvedValueOnce(Response.json({ ...payload(), bundles: [bundle], workflows: [updatedWorkflow] }))
      .mockResolvedValueOnce(Response.json({ ...payload(), bundles: [], workflows: [] })));
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });

    await waitFor(() => expect(result.current.workflowsMap.get(workflow.id)).toEqual(workflow));
    expect(result.current.bundlesMap.get(bundle.id)).toEqual(bundle);
    expect(result.current.bundlesMap.has(embeddedBundles[0].id)).toBe(false);
    expect(result.current.promptsMap.has(workflow.steps[0].promptId)).toBe(true);

    await act(async () => { await result.current.refresh(); });
    expect(result.current.workflowsMap.get(workflow.id)?.steps).toEqual(updatedWorkflow.steps);

    await act(async () => { await result.current.refresh(); });
    expect(result.current.bundles).toEqual([]);
    expect(result.current.workflows).toEqual([]);
    expect(result.current.bundlesMap.size).toBe(0);
    expect(result.current.workflowsMap.size).toBe(0);
    expect(result.current.promptsMap.get(freshPrompt.id)).toEqual(freshPrompt);
  });

  it("retains the last good catalog when API and offline snapshots become corrupt", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(payload()))
      .mockResolvedValueOnce(Response.json({ ...payload(), meta: { promptCount: 99 } }))
      .mockResolvedValueOnce(new Response("corrupt offline snapshot"));
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(result.current.source).toBe("api"));
    const previousMap = result.current.promptsMap;
    const previousIndex = result.current.scorerIndex;

    await act(async () => { await result.current.refresh(); });

    expect(result.current.version).toBe("2.0.0");
    expect(result.current.promptsMap).toBe(previousMap);
    expect(result.current.scorerIndex).toBe(previousIndex);
    expect(result.current.refreshing).toBe(false);
    expect(searchPrompts("quasarlattice", result.current)[0]?.prompt).toEqual(freshPrompt);
  });

  it("uses the offline snapshot, then refreshes on reconnection", async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json(payload()))
      .mockResolvedValueOnce(Response.json(payload([], "3.0.0")));
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(result.current.source).toBe("offline"));
    expect(searchPrompts("quasarlattice", result.current)[0]?.prompt.id).toBe(freshPrompt.id);

    act(() => { window.dispatchEvent(new Event("online")); });

    await waitFor(() => expect(result.current.version).toBe("3.0.0"));
    expect(result.current.prompts).toEqual([]);
    expect(result.current.promptsMap.size).toBe(0);
    expect(searchPrompts("quasarlattice", result.current)).toEqual([]);
  });

  it("retries the API once when connectivity returns during a pending offline fallback", async () => {
    const fallback = deferred<Response>();
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockReturnValueOnce(fallback.promise)
      .mockResolvedValueOnce(Response.json(payload([freshPrompt], "3.0.0")));
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    act(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
    });
    await act(async () => { fallback.resolve(Response.json(payload([], "1.0.0"))); });

    await waitFor(() => expect(result.current.version).toBe("3.0.0"));
    expect(result.current.source).toBe("api");
    expect(result.current.refreshing).toBe(false);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/prompts", "/registry.json", "/api/prompts"]);
  });

  it("cancels queued reconnect attempts on unmount", async () => {
    const fallback = deferred<Response>();
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockReturnValueOnce(fallback.promise);
    vi.stubGlobal("fetch", fetch);
    const { unmount } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    act(() => { window.dispatchEvent(new Event("online")); });

    unmount();
    await act(async () => { fallback.resolve(Response.json(payload())); });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  });

  it("does not roll a live catalog back to an older offline fallback", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json(payload()))
      .mockRejectedValueOnce(new TypeError("connection lost"))
      .mockResolvedValueOnce(Response.json(payload([embeddedPrompts[0]], "1.0.0"))));
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(result.current.source).toBe("api"));
    const previousMap = result.current.promptsMap;

    await act(async () => { await result.current.refresh(); });

    expect(result.current.version).toBe("2.0.0");
    expect(result.current.promptsMap).toBe(previousMap);
    expect(searchPrompts("quasarlattice", result.current)[0]?.prompt.id).toBe(freshPrompt.id);
  });

  it("keeps live data when the service worker serves an older snapshot at the API URL", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(payload()))
      .mockResolvedValueOnce(Response.json(payload([embeddedPrompts[0]], "1.0.0"), {
        headers: { "X-Offline-Fallback": "true" },
      }));
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(result.current.source).toBe("api"));

    await act(async () => { await result.current.refresh(); });

    expect(result.current.version).toBe("2.0.0");
    expect(result.current.source).toBe("api");
    expect(searchPrompts("quasarlattice", result.current)[0]?.prompt.id).toBe(freshPrompt.id);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("accepts a service-worker API fallback on the first load", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload(), {
      headers: { "X-Offline-Fallback": "true" },
    })));
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });

    await waitFor(() => expect(result.current.source).toBe("offline"));
    expect(result.current.promptsMap.get(freshPrompt.id)).toEqual(freshPrompt);
  });

  it("keeps embedded search available when neither source is usable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("invalid registry")));
    const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.source).toBe("embedded");
    expect(searchPrompts("idea wizard", result.current)[0]?.prompt.id).toBe("idea-wizard");
  });

  it("cancels superseded Strict Mode requests without a stale fallback or state update", async () => {
    const stale = deferred<Response>();
    const fetch = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(Response.json(payload()));
    vi.stubGlobal("fetch", fetch);
    const { result, unmount } = renderHook(useRegistry, {
      wrapper: RegistryProvider,
      reactStrictMode: true,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.source).toBe("api"));
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);

    await act(async () => { stale.resolve(Response.json(payload([], "stale"))); });

    expect(result.current.version).toBe("2.0.0");
    expect(fetch).toHaveBeenCalledTimes(2);
    unmount();
    window.dispatchEvent(new Event("online"));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("resolves persisted basket IDs and Spotlight results from the same refreshed snapshot", async () => {
    const request = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(request.promise));
    localStorage.setItem("jfp-basket", JSON.stringify([freshPrompt.id, "currently-unavailable"]));
    render(
      <RegistryProvider>
        <BasketProvider>
          <ToastProvider>
            <SpotlightSearch copyOnSelect={false} />
            <BasketSidebar isOpen onClose={() => {}} />
          </ToastProvider>
        </BasketProvider>
      </RegistryProvider>
    );
    const basket = within(screen.getByRole("dialog", { name: "Shopping basket" }));
    expect(basket.getByText(freshPrompt.id)).toBeInTheDocument();
    expect(basket.getAllByText("Unavailable in this catalog")).toHaveLength(2);
    expect(basket.getByRole("button", { name: "MD Files" })).toBeDisabled();

    await act(async () => { request.resolve(Response.json(payload())); });

    await waitFor(() => expect(basket.getByText(freshPrompt.title)).toBeInTheDocument());
    expect(basket.getByText("currently-unavailable")).toBeInTheDocument();
    expect(basket.getByText("2 Items")).toBeInTheDocument();
    expect(basket.getByRole("button", { name: "MD Files" })).not.toBeDisabled();
    expect(JSON.parse(localStorage.getItem("jfp-basket")!)).toEqual([freshPrompt.id, "currently-unavailable"]);

    act(() => { window.dispatchEvent(new Event("jfp:open-spotlight")); });
    const spotlight = within(screen.getByRole("dialog", { name: "Search prompts" }));
    fireEvent.change(spotlight.getByRole("combobox"), { target: { value: "quasarlattice" } });
    await waitFor(() => expect(spotlight.getByText(freshPrompt.title)).toBeInTheDocument());
    expect(spotlight.queryByText(embeddedPrompts[0].title)).not.toBeInTheDocument();

    fireEvent.click(basket.getByRole("button", { name: "Remove currently-unavailable from basket" }));
    expect(basket.queryByText("currently-unavailable")).not.toBeInTheDocument();
    expect(basket.getByText("1 Item")).toBeInTheDocument();
  });
});

it("resolves history and Spotlight links from the active catalog and drops withdrawn entries", async () => {
  const { resolveHistoryEntry } = await import("@/lib/history/resolve-entry");
  const bundle = { ...embeddedBundles[0], id: "live-bundle", title: "Live Bundle", promptIds: [freshPrompt.id] };
  const workflow = { ...embeddedWorkflows[0], id: "live-workflow", title: "Live Workflow",
    steps: [{ id: "first", promptId: freshPrompt.id, note: "" }] };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ ...payload(), bundles: [bundle], workflows: [workflow] }))
    .mockResolvedValueOnce(Response.json({ ...payload([]), bundles: [], workflows: [] })));
  const { result } = renderHook(useRegistry, { wrapper: RegistryProvider });
  await waitFor(() => expect(result.current.source).toBe("api"));
  function indexedLinks() {
    const { bundles, workflows, promptsMap, scorerIndex } = result.current;
    const destinations = buildSpotlightDestinations(bundles, workflows, promptsMap);
    return searchSpotlight("live", { destinations, promptsMap, scorerIndex, limit: 20 }).map(hit => hit.key);
  }
  expect(indexedLinks()).toEqual(expect.arrayContaining(["/bundles/live-bundle", "/workflows/live-workflow"]));
  const base = { id: "view", userId: "visitor", source: null, searchQuery: null, viewedAt: "2026-12-01T12:00:00Z", duration: null };
  const views = [
    { ...base, resourceType: "prompt" as const, resourceId: freshPrompt.id },
    { ...base, resourceType: "bundle" as const, resourceId: bundle.id },
    { ...base, resourceType: "workflow" as const, resourceId: workflow.id },
  ];
  expect(views.map(view => resolveHistoryEntry(view, "es", result.current))).toMatchObject([
    { title: freshPrompt.title, href: "/es/prompts/" + freshPrompt.id },
    { title: bundle.title, href: "/es/bundles/" + bundle.id },
    { title: workflow.title, href: "/es/workflows/" + workflow.id },
  ]);
  await act(async () => { await result.current.refresh(); });
  expect(indexedLinks()).not.toContain("/bundles/live-bundle");
  expect(indexedLinks()).not.toContain("/workflows/live-workflow");
  expect(views.map(view => resolveHistoryEntry(view, "es", result.current).href)).toEqual([null, null, null]);
});

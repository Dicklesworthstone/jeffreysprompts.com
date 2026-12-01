import { afterEach, describe, expect, it, vi } from "vitest";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows } from "@jeffreysprompts/core/prompts/workflows";
import { fetchRegistry, MAX_REGISTRY_BYTES, REGISTRY_TIMEOUT_MS } from "./registry-client";

function payload() {
  return {
    schemaVersion: 1,
    version: "2.0.0",
    generatedAt: "2026-01-01T00:00:00.000Z",
    prompts: [prompts[0]],
    meta: { promptCount: 1 },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser registry loading", () => {
  it("loads the full public API without account credentials or filtered requests", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(payload()));
    vi.stubGlobal("fetch", fetch);

    const catalog = await fetchRegistry();

    expect(catalog).toMatchObject({ source: "api", version: "2.0.0", prompts: [prompts[0]] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/api/prompts", expect.objectContaining({
      credentials: "omit", cache: "no-cache", signal: expect.any(AbortSignal),
    }));
  });

  it.each([
    ["HTTP error", () => new Response("unavailable", { status: 503 })],
    ["invalid JSON", () => new Response("<html>Unavailable</html>")],
    ["unknown schema", () => Response.json({ ...payload(), schemaVersion: 2 })],
    ["incomplete snapshot", () => Response.json({ ...payload(), meta: { promptCount: 2 } })],
    ["duplicate IDs", () => Response.json({ ...payload(), prompts: [prompts[0], prompts[0]], meta: { promptCount: 2 } })],
    ["minimal prompt records", () => Response.json({ ...payload(), prompts: [{ id: prompts[0].id }] })],
    ["invalid template metadata", () => Response.json({ ...payload(), prompts: [{ ...prompts[0], variables: [{ name: "bad name" }] }] })],
  ])("falls back to the cached registry after an API %s", async (_, response) => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(Response.json(payload()));
    vi.stubGlobal("fetch", fetch);

    expect((await fetchRegistry()).source).toBe("offline");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/prompts", "/registry.json"]);
  });


  it("loads ordered bundle and workflow definitions with the same prompt snapshot", async () => {
    const bundle = { ...bundles[0], id: "live-bundle", promptIds: [prompts[0].id] };
    const workflow = {
      ...workflows[0], id: "live-workflow",
      steps: [
        { id: "first", promptId: prompts[0].id, note: "Start here" },
        { id: "again", promptId: prompts[0].id, note: "Revisit the result" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      ...payload(), bundles: [bundle], workflows: [workflow],
      meta: { promptCount: 1, bundleCount: 1, workflowCount: 1 },
    })));

    expect(await fetchRegistry()).toMatchObject({
      source: "api", prompts: [prompts[0]], bundles: [bundle], workflows: [workflow],
    });
  });

  it("uses compatible embedded collections only when a legacy snapshot omits their fields", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...payload(), prompts, meta: { promptCount: prompts.length } }))
      .mockResolvedValueOnce(Response.json({
        ...payload(), prompts, bundles: [], workflows: [],
        meta: { promptCount: prompts.length, bundleCount: 0, workflowCount: 0 },
      }))
      .mockResolvedValueOnce(Response.json({ ...payload(), prompts: [], meta: { promptCount: 0 } }));
    vi.stubGlobal("fetch", fetch);

    expect(await fetchRegistry()).toMatchObject({ bundles, workflows });
    expect(await fetchRegistry()).toMatchObject({ bundles: [], workflows: [] });
    expect(await fetchRegistry()).toMatchObject({ prompts: [], bundles: [], workflows: [] });
  });

  it.each([
    ["duplicate bundles", { bundles: [bundles[0], bundles[0]] }],
    ["duplicate workflows", { workflows: [workflows[0], workflows[0]] }],
    ["incomplete bundles", { bundles: [bundles[0]], meta: { promptCount: 1, bundleCount: 2 } }],
    ["omitted workflow records", { meta: { promptCount: 1, workflowCount: 1 } }],
    ["malformed bundle", { bundles: [{ ...bundles[0], promptIds: "idea-wizard" }] }],
    ["malformed workflow", { workflows: [{ ...workflows[0], steps: [{ promptId: prompts[0].id }] }] }],
    ["duplicate workflow steps", { workflows: [{ ...workflows[0], steps: [workflows[0].steps[0], workflows[0].steps[0]] }] }],
  ])("rejects %s before publishing any part of the catalog", async (_, invalid) => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ ...payload(), ...invalid }))
      .mockResolvedValueOnce(Response.json(payload())));

    expect((await fetchRegistry()).source).toBe("offline");
  });

  it("rejects corrupt fallback data instead of returning a partial catalog", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ ...payload(), prompts: [prompts[0], { id: "broken" }] })));

    await expect(fetchRegistry()).rejects.toThrow();
  });

  it("recognizes a verified service-worker fallback served at the API URL", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(payload(), {
      headers: { "X-Offline-Fallback": "true" },
    }));
    vi.stubGlobal("fetch", fetch);

    expect((await fetchRegistry()).source).toBe("offline");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("accepts an authoritative empty catalog", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      ...payload(), prompts: [], meta: { promptCount: 0 },
    })));
    expect((await fetchRegistry()).prompts).toEqual([]);
  });

  it("bounds response streams even without a Content-Length header", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_REGISTRY_BYTES + 1)); },
      cancel,
    });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(Response.json(payload())));

    expect((await fetchRegistry()).source).toBe("offline");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects oversized declared bodies without reading them", async () => {
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), {
        headers: { "Content-Length": String(MAX_REGISTRY_BYTES + 1) },
      }))
      .mockResolvedValueOnce(Response.json(payload())));

    expect((await fetchRegistry()).source).toBe("offline");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["headers", "body"])("times out stalled %s and attempts the offline fallback", async (phase) => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const fetch = vi.fn()
      .mockImplementationOnce(() => phase === "headers"
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(new ReadableStream({ cancel }))))
      .mockResolvedValueOnce(Response.json(payload()));
    vi.stubGlobal("fetch", fetch);
    const result = fetchRegistry();

    await vi.advanceTimersByTimeAsync(REGISTRY_TIMEOUT_MS);

    expect((await result).source).toBe("offline");
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    if (phase === "body") expect(cancel).toHaveBeenCalledOnce();
  });

  it("does not start fallback requests after caller cancellation", async () => {
    const fetch = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const result = fetchRegistry(controller.signal);
    controller.abort();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  });
});

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prompts as embeddedPrompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { POST, DELETE } from "@/app/api/admin/featured/route";
import { GET } from "@/app/api/featured/route";
import { useFeaturedPrompts } from "./useFeaturedPrompts";

const catalog: Prompt[] = Array.from({ length: 10 }, (_, index) => ({
  ...embeddedPrompts[0],
  id: "curated-" + index,
  title: "Curated prompt " + index,
  featured: index === 1 || index === 3,
}));
const defaults = [catalog[1], catalog[3], catalog[0], catalog[2], catalog[4], catalog[5]];
const token = "homepage-curation-test";
const origin = "https://jeffreysprompts.test";

async function addPick(resourceId: string, overrides: Record<string, unknown> = {}) {
  const response = await POST(new NextRequest(origin + "/api/admin/featured", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ resourceId, resourceType: "prompt", featureType: "staff_pick", ...overrides }),
  }));
  expect(response.status).toBe(200);
  return (await response.json()).data as { id: string };
}

beforeEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_featured_content_store__;
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_ADMIN_TOKEN", token);
  vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("homepage curation from the published API", () => {
  it("keeps discovery available while loading and cancels abandoned requests", () => {
    const transport = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", transport);
    const { result, unmount } = renderHook(() => useFeaturedPrompts(catalog));
    expect(result.current).toEqual(defaults);
    expect(transport).toHaveBeenCalledTimes(2);
    unmount();
    for (const [, options] of transport.mock.calls) expect(options.signal.aborted).toBe(true);
  });

  it("shows live staff picks before featured prompts in the published order, once per known prompt", async () => {
    await addPick(catalog[7].id, { position: 5 });
    await addPick("missing-from-registry", { position: 10 });
    await addPick(catalog[8].id, { position: 20 });
    await addPick(catalog[8].id, { featureType: "featured", position: 0 });
    await addPick(catalog[6].id, { featureType: "featured", position: 10 });
    await addPick(catalog[0].id, { featureType: "spotlight" });
    await addPick(catalog[2].id, { startAt: new Date(Date.now() + 86_400_000).toISOString() });
    await addPick(catalog[3].id, {
      startAt: new Date(Date.now() - 172_800_000).toISOString(),
      endAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const removed = await addPick(catalog[4].id);
    await DELETE(new NextRequest(origin + "/api/admin/featured?id=" + removed.id, {
      method: "DELETE", headers: { Authorization: "Bearer " + token },
    }));
    const transport = vi.fn().mockImplementation((url: string) => GET(new NextRequest(origin + url)));
    vi.stubGlobal("fetch", transport);

    const { result } = renderHook(() => useFeaturedPrompts(catalog));
    await waitFor(() => expect(result.current.map(prompt => prompt.id)).toEqual([
      catalog[7].id, catalog[8].id, catalog[6].id,
    ]));
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      "/api/featured?type=staff_pick&resourceType=prompt&limit=50",
      "/api/featured?type=featured&resourceType=prompt&limit=50",
    ]);
    expect(catalog[7].featured).toBe(false);
  });

  it("limits the landing section to six without changing each group's server order", async () => {
    for (let index = 0; index < 8; index++) {
      await addPick(catalog[index].id, { position: 8 - index });
    }
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => GET(new NextRequest(origin + url))));
    const { result } = renderHook(() => useFeaturedPrompts(catalog));
    await waitFor(() => expect(result.current.map(prompt => prompt.id)).toEqual(
      [7, 6, 5, 4, 3, 2].map(index => catalog[index].id),
    ));
  });

  it("resolves accepted selections against registry updates without refetching curation", async () => {
    await addPick(catalog[8].id, { position: 0 });
    await addPick(catalog[7].id, { position: 1 });
    const transport = vi.fn().mockImplementation((url: string) => GET(new NextRequest(origin + url)));
    vi.stubGlobal("fetch", transport);
    const { result, rerender } = renderHook(({ prompts }) => useFeaturedPrompts(prompts), {
      initialProps: { prompts: catalog.slice(0, 8) },
    });
    await waitFor(() => expect(result.current.map(prompt => prompt.id)).toEqual([catalog[7].id]));
    rerender({ prompts: catalog });
    expect(result.current.map(prompt => prompt.id)).toEqual([catalog[8].id, catalog[7].id]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("uses the defaults without asking on a site without storage", () => {
    vi.stubEnv("JFP_NO_STORAGE", "1");
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    expect(renderHook(() => useFeaturedPrompts(catalog)).result.current).toEqual(defaults);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["empty", "unavailable", "malformed"] as const)(
    "uses embedded discovery defaults when curation is %s",
    async mode => {
      if (mode === "unavailable") vi.stubEnv("NODE_ENV", "production");
      const responses: Promise<Response>[] = [];
      const transport = vi.fn().mockImplementation((url: string) => {
        const response = mode === "malformed"
          ? Promise.resolve(Response.json({ success: true, data: null }))
          : GET(new NextRequest(origin + url));
        responses.push(response);
        return response;
      });
      vi.stubGlobal("fetch", transport);
      const { result } = renderHook(() => useFeaturedPrompts(catalog));
      await act(async () => { await Promise.all(responses); });
      expect(result.current).toEqual(defaults);
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );
});

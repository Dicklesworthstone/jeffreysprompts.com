/** @vitest-environment node */
import { NextRequest } from "next/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST, PATCH, DELETE } from "@/app/api/admin/featured/route";
import { GET as publicGET } from "@/app/api/featured/route";

const token = "featured-integration-admin";
const url = "https://jeffreysprompts.test/api/admin/featured";
const base = { resourceType: "prompt", resourceId: "idea-wizard", featureType: "staff_pick" };
function request(method = "GET", body?: unknown, params = "") {
  return new NextRequest(url + params, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function create(overrides: Record<string, unknown> = {}) {
  const response = await POST(request("POST", { ...base, ...overrides }));
  expect(response.status).toBe(200);
  return (await response.json()).data;
}

describe("featured curation through real API handlers", () => {
  beforeEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).__jfp_featured_content_store__;
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("JFP_ADMIN_TOKEN", token);
    vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("publishes accepted changes, preserves inactive history and derives the actor server-side", async () => {
    const item = await create({ featuredBy: "forged-owner" });
    expect(item.featuredBy).toBe("super_admin");
    const published = await publicGET(new NextRequest("https://jeffreysprompts.test/api/featured?type=staff_pick"));
    expect((await published.json()).data.map((entry: { id: string }) => entry.id)).toEqual([item.id]);

    const changed = await PATCH(request("PATCH", { id: item.id, headline: "Recommended by the team" }));
    expect(changed.status).toBe(200);
    expect((await changed.json()).data.headline).toBe("Recommended by the team");
    expect(changed.headers.get("cache-control")).toBe("no-store");

    const removed = await DELETE(request("DELETE", undefined, "?id=" + item.id));
    expect(removed.status).toBe(200);
    expect((await removed.json()).data.isActive).toBe(false);
    expect((await (await publicGET(new NextRequest("https://jeffreysprompts.test/api/featured"))).json()).data).toEqual([]);
    const history = await GET(request("GET", undefined, "?includeInactive=true"));
    expect((await history.json()).data[0]).toMatchObject({ id: item.id, isActive: false });
  });

  it("returns full admin pagination totals including schedules and inactive entries", async () => {
    const first = await create({ position: 0 });
    const second = await create({ resourceId: "future", position: 1, startAt: "2099-01-01T00:00:00Z" });
    const third = await create({ resourceId: "inactive", position: 2 });
    await DELETE(request("DELETE", undefined, "?id=" + third.id));
    const response = await GET(request("GET", undefined, "?includeInactive=true&limit=2&page=2"));
    const body = await response.json();
    expect(body.meta).toEqual({ count: 1, page: 2, limit: 2, total: 3, totalPages: 2 });
    expect(body.data.map((item: { id: string }) => item.id)).toEqual([third.id]);
    expect(body.stats).toMatchObject({ total: 3, active: 1 });
    const visible = await publicGET(new NextRequest("https://jeffreysprompts.test/api/featured"));
    expect((await visible.json()).data.map((item: { id: string }) => item.id)).toEqual([first.id]);
    expect(second.startAt).toBe("2099-01-01T00:00:00.000Z");
  });

  it("moves by the complete current type order instead of the visible page", async () => {
    const first = await create({ position: 10 });
    const second = await create({ resourceId: "second", position: 20 });
    const third = await create({ resourceId: "third", position: 30 });
    const other = await create({ resourceId: "different-type", featureType: "spotlight", position: 70 });
    const response = await PATCH(request("PATCH", { action: "move", id: third.id, direction: "up" }));
    expect(response.status).toBe(200);
    const items = (await (await GET(request("GET", undefined, "?type=staff_pick"))).json()).data;
    expect(items.map((item: { id: string }) => item.id)).toEqual([first.id, third.id, second.id]);
    const spotlights = (await (await GET(request("GET", undefined, "?type=spotlight"))).json()).data;
    expect(spotlights[0]).toMatchObject({ id: other.id, position: 70 });
  });

  it.each([
    { resourceId: {} },
    { position: -1 },
    { position: 1.5 },
    { startAt: "not-a-date" },
    { startAt: "2030-01-02T00:00:00Z", endAt: "2030-01-01T00:00:00Z" },
    { headline: "x".repeat(281) },
  ])("rejects malformed records before they can poison persistence: %j", async fields => {
    const response = await POST(request("POST", { ...base, ...fields }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_fields");
    const body = await (await GET(request())).json();
    expect(body.stats.total).toBe(0);
  });

  it("rejects malformed moves/reorders and overlapping future schedules", async () => {
    const item = await create({ startAt: "2099-01-01T00:00:00Z", endAt: "2099-01-10T00:00:00Z" });
    const duplicate = await POST(request("POST", {
      ...base, startAt: "2099-01-05T00:00:00Z", endAt: "2099-01-12T00:00:00Z",
    }));
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error).toBe("already_featured");
    expect((await PATCH(request("PATCH", { action: "reorder", ids: [item.id, item.id] }))).status).toBe(400);
    expect((await PATCH(request("PATCH", { action: "move", id: item.id, direction: "left" }))).status).toBe(400);
    expect((await PATCH(request("PATCH", { action: "move", id: item.id, direction: "up" }))).status).toBe(404);
  });

  it("returns retryable uncacheable failure for every unconfigured production operation", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const responses = [
      await GET(request()),
      await POST(request("POST", base)),
      await PATCH(request("PATCH", { id: "missing", headline: "change" })),
      await DELETE(request("DELETE", undefined, "?id=missing")),
      await publicGET(new NextRequest("https://jeffreysprompts.test/api/featured")),
    ];
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("retry-after")).toBe("5");
      expect((await response.json()).error).toBe("storage_unavailable");
    }
  });

  it("rejects an unauthorized mutation before contacting persistence", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://featured-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "secret");
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    const response = await POST(new NextRequest(url, {
      method: "POST", body: JSON.stringify(base), headers: { "Content-Type": "application/json" },
    }));
    expect(response.status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
  });
});

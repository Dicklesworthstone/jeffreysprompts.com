import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/app/[locale]/roadmap/[id]/FeatureCommentForm", () => ({ FeatureCommentForm: () => null }));
vi.mock("@/app/[locale]/roadmap/[id]/FeatureVotePanel", () => ({ FeatureVotePanel: () => null }));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("serves the published board and details through HTML and REST without storage credentials", async () => {
  // Capture production storage policy before loading components compiled with
  // Vitest's development JSX transform.
  await import("@/lib/roadmap/roadmap-repository");
  vi.stubEnv("NODE_ENV", "test");
  const list = await import("@/app/api/roadmap/route");
  const detail = await import("@/app/api/roadmap/[id]/route");
  const board = await import("@/app/[locale]/roadmap/page");
  const page = await import("@/app/[locale]/roadmap/[id]/page");
  const params = Promise.resolve({ id: "feat-002", locale: "en" });
  const url = "http://localhost/api/roadmap";
  const response = await list.GET(new NextRequest(url + "?grouped=true&stats=true"));
  expect(response.status).toBe(200);
  expect((await response.json()).roadmap.in_progress).toContainEqual(expect.objectContaining({ id: "feat-002" }));
  const item = await detail.GET(new NextRequest(url + "/feat-002"), { params });
  expect(item.status).toBe(200);
  expect(await item.json()).toMatchObject({ feature: { title: "Prompt Version History" }, hasVoted: false });
  expect(renderToStaticMarkup(await board.default({ params }))).toContain("Prompt Version History");
  expect(renderToStaticMarkup(await page.default({ params }))).toContain("Prompt Version History");
});

it("returns an uncached outage when configured shared storage fails, including for a seed", async () => {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://roadmap.example.test");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 })));
  const detail = await import("@/app/api/roadmap/[id]/route");
  const response = await detail.GET(new NextRequest("http://localhost/api/roadmap/feat-002"), {
    params: Promise.resolve({ id: "feat-002" }),
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

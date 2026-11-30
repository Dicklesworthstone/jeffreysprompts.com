import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { createHash } from "node:crypto";
import { buildRegistryPayload } from "@jeffreysprompts/core/export";
import { GET } from "./route";

function makeRequest(url: string, headers?: Record<string, string>): NextRequest {
  return new NextRequest(url, { headers });
}

// Pick real data for filter tests
const ideationPrompts = prompts.filter((p) => p.category === "ideation");
const nonIdeationPrompts = prompts.filter((p) => p.category !== "ideation");
const featuredPrompts = prompts.filter((p) => p.featured);
const nonFeaturedPrompts = prompts.filter((p) => !p.featured);

// Find a tag present on some but not all prompts
const tagForFilter = "brainstorming";
const promptsWithTag = prompts.filter((p) => p.tags.includes(tagForFilter));

describe("/api/prompts GET", () => {
  it("returns 200 with full registry", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.prompts).toHaveLength(prompts.length);
    expect(data.meta).toBeDefined();
    expect(data.meta.promptCount).toBe(prompts.length);
  });

  it("returns minimal list when minimal=true", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts?minimal=true"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.prompts).toHaveLength(prompts.length);
    expect(data.meta.count).toBe(prompts.length);
  });

  it("filters by category", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts?category=ideation"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.prompts).toHaveLength(ideationPrompts.length);

    const ids = data.prompts.map((p: { id: string }) => p.id);
    for (const p of ideationPrompts) {
      expect(ids).toContain(p.id);
    }
    for (const p of nonIdeationPrompts) {
      expect(ids).not.toContain(p.id);
    }
  });

  it("filters by tag", async () => {
    const res = await GET(makeRequest(`http://localhost/api/prompts?tag=${tagForFilter}`));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.prompts).toHaveLength(promptsWithTag.length);
    for (const p of data.prompts) {
      expect(p.tags).toContain(tagForFilter);
    }
  });

  it("filters by featured", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts?featured=true"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.prompts).toHaveLength(featuredPrompts.length);

    const ids = data.prompts.map((p: { id: string }) => p.id);
    for (const p of featuredPrompts) {
      expect(ids).toContain(p.id);
    }
    for (const p of nonFeaturedPrompts) {
      expect(ids).not.toContain(p.id);
    }
  });

  it("filters minimal list by category", async () => {
    const docPrompts = prompts.filter((p) => p.category === "documentation");
    const res = await GET(makeRequest("http://localhost/api/prompts?minimal=true&category=documentation"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.prompts).toHaveLength(docPrompts.length);
    expect(data.meta.count).toBe(docPrompts.length);
  });

  it("uses the same serialized payload as the static catalog build", async () => {
    const response = await GET(makeRequest("http://localhost/api/prompts"));
    const body = await response.text();
    const { version, generatedAt } = JSON.parse(body);
    expect(body).toBe(JSON.stringify(buildRegistryPayload(version, generatedAt)));
    expect(response.headers.get("ETag")).toBe(`"${createHash("sha256").update(body).digest("hex")}"`);
  });

  it("projects the same filtered selection for minimal and full requests", async () => {
    const url = "http://localhost/api/prompts?featured=true";
    const full = await (await GET(makeRequest(url))).json();
    const minimal = await (await GET(makeRequest(url + "&minimal=true"))).json();
    expect(minimal.prompts.map((p: { id: string }) => p.id))
      .toEqual(full.prompts.map((p: { id: string }) => p.id));
    expect(minimal.meta.count).toBe(full.meta.promptCount);
    expect(minimal.prompts.every((p: object) => !("content" in p))).toBe(true);
  });

  it("sets ETag header", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts"));

    expect(res.headers.get("ETag")).toBeTruthy();
  });

  it("returns 304 when ETag matches", async () => {
    const firstRes = await GET(makeRequest("http://localhost/api/prompts"));
    const etag = firstRes.headers.get("ETag")!;

    const secondRes = await GET(makeRequest("http://localhost/api/prompts", { "if-none-match": etag }));
    expect(secondRes.status).toBe(304);
    expect(secondRes.headers.get("ETag")).toBe(etag);
    expect(secondRes.headers.get("Cache-Control")).toBe(firstRes.headers.get("Cache-Control"));

    const weak = await GET(makeRequest("http://localhost/api/prompts", {
      "if-none-match": `"previous", W/${etag}`,
    }));
    expect(weak.status).toBe(304);
    expect(await weak.text()).toBe("");
  });

  it("sets cache-control headers", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts"));

    expect(res.headers.get("Cache-Control")).toContain("public");
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    expect(res.headers.get("Cache-Control")).toContain("stale-while-revalidate=300");
  });

  it("sets Vary header", async () => {
    const res = await GET(makeRequest("http://localhost/api/prompts"));

    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
  });

  it("generates different ETags for different filter params", async () => {
    const res1 = await GET(makeRequest("http://localhost/api/prompts"));
    const res2 = await GET(makeRequest("http://localhost/api/prompts?category=ideation"));

    expect(res1.headers.get("ETag")).not.toBe(res2.headers.get("ETag"));
  });
});

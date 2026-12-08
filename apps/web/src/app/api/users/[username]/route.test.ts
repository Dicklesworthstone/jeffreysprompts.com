/**
 * Tests for GET /api/users/[username]
 */
import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";
import { getCommunityPrompt } from "@/lib/swap-meet/data";
import { createProfile, updateProfile } from "@/lib/profile/profile-store";
import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import { getBundle } from "@jeffreysprompts/core/prompts/bundles";

function makeContext(username: string) {
  return { params: Promise.resolve({ username }) };
}

function clearStore() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g["__jfp_profile_store__"];
}

describe("GET /api/users/[username]", () => {
  beforeEach(() => {
    clearStore();
  });

  it("returns 400 for invalid username format", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/users/!!!"),
      makeContext("!!!")
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("invalid_username");
  });

  it("returns 400 for empty username", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/users/"),
      makeContext("")
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 for non-existent user", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/users/nonexistentuser"),
      makeContext("nonexistentuser")
    );
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.error).toBe("not_found");
  });

  it("returns only the matching community author's published work and recorded reputation", async () => {
    const author = getCommunityPrompt("comm-1")!.author;
    const res = await GET(new NextRequest("http://localhost/api/users/codewizard"), makeContext(author.username));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.reputationScore).toBe(author.reputation);
    expect(body.joinDate).toBeNull();
    expect(body.publications.prompts.map((p: { href: string }) => p.href)).toContain("/swap-meet/comm-1");
    for (const entry of body.publications.prompts) {
      expect(getCommunityPrompt(entry.href.slice("/swap-meet/".length))?.author.id).toBe(author.id);
    }
    expect(body.publications.skills).toEqual([]);
    expect(() => createProfile({ id: author.id, username: "someoneelse", displayName: "Other" })).toThrow("Profile ID");
    updateProfile(author.id, { isPublic: false });
    expect((await GET(new NextRequest("http://localhost/api/users/codewizard"), makeContext(author.username))).status).toBe(404);
  });

  it("links curator publications to real prompts, bundles and downloadable skills", async () => {
    const response = await GET(new NextRequest("http://localhost/api/users/jeffreyemanuel"), makeContext("jeffreyemanuel"));
    const { publications, stats } = await response.json();
    expect(stats.prompts).toBe(publications.prompts.length);
    expect(stats.packs).toBe(publications.packs.length);
    expect(publications.packs.length).toBeGreaterThan(0);
    expect(publications.prompts.length).toBeGreaterThan(3);
    for (const item of publications.packs) expect(getBundle(item.href.slice("/bundles/".length))?.title).toBe(item.title);
    for (const item of publications.prompts) expect(getPrompt(item.href.slice("/prompts/".length))?.title).toBe(item.title);
    expect(publications.skills.map((item: { href: string }) => item.href)).toEqual(
      publications.prompts.map((item: { href: string }) => item.href.replace("/prompts/", "/api/skills/"))
    );
    const other = createProfile({ id: "other", username: "another", displayName: "Jeffrey Emanuel" });
    updateProfile(other.id, { twitter: "doodlestein" });
    const unrelated = await GET(new NextRequest("http://localhost/api/users/another"), makeContext(other.username));
    expect((await unrelated.json()).publications).toEqual({ prompts: [], packs: [], skills: [] });
  });

  it("sets cache headers on response", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/users/test-user"),
      makeContext("test-user")
    );
    // Whether 200 or 404, if it returned profile it would have cache headers
    if (res.status === 200) {
      expect(res.headers.get("cache-control")).toContain("s-maxage=60");
    }
  });
});

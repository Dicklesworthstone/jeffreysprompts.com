import { describe, expect, it } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { buildScorerIndex } from "@jeffreysprompts/core/search";
import type { SavedPersonalPrompt } from "./personal-prompt-record";
import { buildSpotlightDestinations, searchSpotlight } from "./spotlight-catalog";

const personal: SavedPersonalPrompt = {
  schemaVersion: 1,
  id: "11111111-1111-4111-8111-111111111111",
  revision: "33333333-3333-4333-8333-333333333333",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  prompt: {
    id: "idea-wizard",
    title: "Zirconatlas",
    description: "Copperharbor instructions for a personal project.",
    category: "testing",
    tags: ["velvetorbit"],
    author: "Amberwillow",
    version: "1.0.0",
    created: "2026-01-01",
    content: "Use Mercuryquill to carefully review {{PROJECT}} before releasing it.",
    variables: [{ name: "PROJECT", label: "Saffroncanvas", type: "text" }],
    whenToUse: ["During mosaicdeadline"],
    tips: ["Prefer silverlantern"],
    examples: ["Try verdantfolio"],
  },
};

const published: Prompt = {
  id: personal.prompt.id,
  title: "Published catalog instructions",
  description: "A separately published prompt with the same authored ID.",
  category: "ideation",
  tags: ["public"],
  author: "Catalog author",
  version: "1.0.0",
  created: "2026-01-01",
  content: "Generate three practical ideas and explain their tradeoffs.",
};

function search(query: string, records: SavedPersonalPrompt[] = [personal], category?: Prompt["category"]) {
  const promptsMap = new Map([[published.id, published]]);
  return searchSpotlight(query, {
    promptsMap,
    scorerIndex: buildScorerIndex([published]),
    destinations: buildSpotlightDestinations([], [], promptsMap, [], records),
    category,
    limit: 100,
  });
}

describe("personal prompts in Spotlight", () => {
  it("keeps copied definitions distinct and routes to their saved record identities", () => {
    const copy: SavedPersonalPrompt = {
      ...personal,
      id: "22222222-2222-4222-8222-222222222222",
      prompt: { ...personal.prompt, title: "Zirconatlas second copy" },
    };
    const results = search("Zirconatlas", [personal, copy])
      .filter(({ item }) => "kind" in item && item.kind === "Personal prompt");

    expect(results).toHaveLength(2);
    expect(new Set(results.map(({ key }) => key))).toEqual(new Set([
      "/contribute#personal=" + personal.id,
      "/contribute#personal=" + copy.id,
    ]));
    for (const entry of [personal, copy]) {
      expect(results.find(({ item }) => item.id === entry.id)?.item).toMatchObject({
        id: entry.id,
        title: entry.prompt.title,
        kind: "Personal prompt",
        href: "/contribute#personal=" + entry.id,
      });
    }
  });

  it.each([
    ["title", "Zirconatlas"],
    ["description", "Copperharbor"],
    ["body", "Mercuryquill"],
    ["tags", "velvetorbit"],
    ["author", "Amberwillow"],
    ["variable labels", "Saffroncanvas"],
    ["usage guidance", "mosaicdeadline"],
    ["tips", "silverlantern"],
    ["examples", "verdantfolio"],
  ])("finds authored %s in the local personal catalog", (_field, query) => {
    expect(search(query)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: "/contribute#personal=" + personal.id,
        item: expect.objectContaining({ id: personal.id, kind: "Personal prompt" }),
      }),
    ]));
  });

  it("searches authored IDs while preserving public and private sources with the same ID", () => {
    const promptsMap = new Map([[published.id, published]]);
    const destinations = buildSpotlightDestinations([], [], promptsMap, [], [personal]);
    const results = searchSpotlight(personal.prompt.id, {
      promptsMap,
      scorerIndex: buildScorerIndex([published]),
      destinations,
      limit: 100,
    });

    expect(results.find(({ key }) => key === "prompt:" + published.id)?.item).toEqual(published);
    expect(results.find(({ key }) => key === "/contribute#personal=" + personal.id)?.item)
      .toMatchObject({ id: personal.id, title: personal.prompt.title, kind: "Personal prompt" });
    expect([...promptsMap.entries()]).toEqual([[published.id, published]]);
    expect(promptsMap.has(personal.id)).toBe(false);
  });

  it("applies category filters to personal matches and category-only browsing", () => {
    const personalKey = "/contribute#personal=" + personal.id;
    expect(search("Zirconatlas", [personal], "testing").map(({ key }) => key)).toContain(personalKey);
    expect(search("Zirconatlas", [personal], "ideation").map(({ key }) => key)).not.toContain(personalKey);
    expect(search("", [personal], "testing").map(({ key }) => key)).toContain(personalKey);
    expect(search("", [personal], "ideation").map(({ key }) => key)).not.toContain(personalKey);
  });

  it("removes personal results when the library snapshot no longer contains the record", () => {
    expect(search("Zirconatlas", []).map(({ key }) => key)).not.toContain("/contribute#personal=" + personal.id);
    const defaults = buildSpotlightDestinations([], [], new Map());
    expect(defaults.flatMap(({ documents }) => [...documents.values()])
      .filter((item) => item.kind === "Personal prompt")).toEqual([]);
  });
});


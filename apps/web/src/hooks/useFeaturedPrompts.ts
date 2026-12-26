"use client";

import { useEffect, useMemo, useState } from "react";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { siteHasStorage } from "@/lib/redis-command";

const HOME_FEATURE_TYPES = ["staff_pick", "featured"] as const;
const HOME_FEATURE_LIMIT = 6;

async function fetchPromptSelections(type: typeof HOME_FEATURE_TYPES[number], signal: AbortSignal): Promise<string[]> {
  const response = await fetch(
    `/api/featured?type=${type}&resourceType=prompt&limit=50`,
    { signal },
  );
  // Read error replies too: one that is never read keeps its request open.
  const body: unknown = await response.json();
  if (!response.ok) throw new Error("Featured prompts are unavailable");
  if (!body || typeof body !== "object" || !("success" in body) || body.success !== true ||
      !("data" in body) || !Array.isArray(body.data)) {
    throw new Error("Invalid featured prompts response");
  }
  return body.data.map((item: unknown) => {
    if (!item || typeof item !== "object" ||
        !("resourceType" in item) || item.resourceType !== "prompt" ||
        !("featureType" in item) || item.featureType !== type ||
        !("resourceId" in item) || typeof item.resourceId !== "string" || !item.resourceId) {
      throw new Error("Invalid featured prompt selection");
    }
    return item.resourceId;
  });
}

/** Resolve live staff picks before featured entries, keeping each server order. */
export function useFeaturedPrompts(prompts: Prompt[]): Prompt[] {
  const [selectionIds, setSelectionIds] = useState<string[]>([]);

  useEffect(() => {
    if (!siteHasStorage()) return;
    const controller = new AbortController();
    void Promise.all(HOME_FEATURE_TYPES.map(type => fetchPromptSelections(type, controller.signal)))
      .then(groups => {
        if (!controller.signal.aborted) setSelectionIds(groups.flat());
      })
      .catch(() => {
        if (!controller.signal.aborted) setSelectionIds([]);
      });
    return () => controller.abort();
  }, []);

  return useMemo(() => {
    const byId = new Map(prompts.map(prompt => [prompt.id, prompt]));
    const seen = new Set<string>();
    const curated: Prompt[] = [];
    for (const id of selectionIds) {
      const prompt = byId.get(id);
      if (!prompt || seen.has(id)) continue;
      seen.add(id);
      curated.push(prompt);
      if (curated.length === HOME_FEATURE_LIMIT) break;
    }
    if (curated.length > 0) return curated;

    // Preserve useful discovery when curation is empty or storage is offline.
    return [
      ...prompts.filter(prompt => prompt.featured),
      ...prompts.filter(prompt => !prompt.featured),
    ].slice(0, HOME_FEATURE_LIMIT);
  }, [prompts, selectionIds]);
}

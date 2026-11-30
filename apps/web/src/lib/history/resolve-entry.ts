import { getBundle } from "@jeffreysprompts/core/prompts/bundles";
import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import { getWorkflow } from "@jeffreysprompts/core/prompts/workflows";
import { localizeHref } from "@/i18n/config";
import { getCommunityPrompt } from "@/lib/swap-meet/data";
import type { ViewHistoryEntry } from "./types";

export function resolveHistoryEntry(entry: ViewHistoryEntry, locale: string) {
  const { resourceType, resourceId, searchQuery } = entry;
  const fallback = {
    ...entry,
    title: resourceId ?? resourceType,
    category: null,
    href: null,
    kindLabel: resourceType,
  };

  if (resourceType === "search") {
    return {
      ...fallback,
      kindLabel: "Search",
      title: searchQuery ? `Search: ${searchQuery}` : "Search",
      href: localizeHref(locale, searchQuery ? `/?q=${encodeURIComponent(searchQuery)}` : "/"),
    };
  }

  if (!resourceId) return fallback;

  function describe(kindLabel: string, path: string, resource: { id: string; title: string; category?: string } | null | undefined) {
    return {
      ...fallback,
      kindLabel,
      title: resource?.title ?? fallback.title,
      category: resource?.category ?? null,
      href: resource ? localizeHref(locale, `${path}/${resource.id}`) : null,
    };
  }

  switch (resourceType) {
    case "prompt": return describe("Prompt", "/prompts", getPrompt(resourceId));
    case "community-prompt": return describe("Community Prompt", "/swap-meet", getCommunityPrompt(resourceId));
    case "workflow": return describe("Workflow", "/workflows", getWorkflow(resourceId));
    case "bundle": return describe("Bundle", "/bundles", getBundle(resourceId));
    default: return fallback;
  }
}

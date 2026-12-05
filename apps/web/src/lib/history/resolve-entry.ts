import type { useRegistry } from "@/contexts/registry-context";
import { localizeHref } from "@/i18n/config";
import { getCommunityPrompt } from "@/lib/swap-meet/data";
import type { ViewHistoryEntry } from "./types";

type HistoryCatalog = Pick<ReturnType<typeof useRegistry>, "promptsMap" | "bundlesMap" | "workflowsMap">;

export function resolveHistoryEntry(entry: ViewHistoryEntry, locale: string, catalog: HistoryCatalog) {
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
    case "prompt": return describe("Prompt", "/prompts", catalog.promptsMap.get(resourceId));
    case "community-prompt": return describe("Community Prompt", "/swap-meet", getCommunityPrompt(resourceId));
    case "workflow": return describe("Workflow", "/workflows", catalog.workflowsMap.get(resourceId));
    case "bundle": return describe("Bundle", "/bundles", catalog.bundlesMap.get(resourceId));
    default: return fallback;
  }
}

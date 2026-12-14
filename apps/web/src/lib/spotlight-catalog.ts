import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Prompt, PromptCategory } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { buildScorerIndex, searchScorerIndex, type ScorerIndex } from "@jeffreysprompts/core/search";
import { searchPrompts } from "@jeffreysprompts/core/search/engine";
import { communityPrompts } from "./swap-meet/data";
import type { SavedWorkflow } from "./workflow-library-record";
import type { SavedPersonalPrompt } from "./personal-prompt-record";
import { personalPromptHref } from "./personal-prompt-link";

interface Destination extends Pick<Prompt, "id" | "title" | "description" | "content" | "tags" | "featured"> {
  kind: "Bundle" | "Workflow" | "Saved workflow" | "Community prompt" | "Personal prompt";
  href: string;
  categories: PromptCategory[];
}

export interface SpotlightResult {
  key: string;
  item: Prompt | Destination;
  score: number;
}

function indexDestinations(documents: Destination[]) {
  return {
    documents: new Map(documents.map((doc) => [doc.id, doc])),
    index: buildScorerIndex(documents),
  };
}

const community = indexDestinations(communityPrompts.map((prompt) => ({
  id: prompt.id,
  title: prompt.title,
  description: prompt.description,
  content: [prompt.author.displayName, prompt.author.username, prompt.content].join("\n"),
  tags: prompt.tags,
  featured: prompt.featured,
  kind: "Community prompt",
  href: `/swap-meet/${encodeURIComponent(prompt.id)}`,
  categories: [prompt.category],
})));

export function buildSpotlightDestinations(
  bundles: Bundle[], workflows: Workflow[], prompts: Map<string, Prompt>,
  savedWorkflows: readonly SavedWorkflow[] = [],
  personalPrompts: readonly SavedPersonalPrompt[] = [],
) {
  function members(ids: string[]) {
    const resolved = ids.flatMap(id => prompts.get(id) ?? []);
    return {
      categories: [...new Set(resolved.map(prompt => prompt.category))],
      titles: resolved.map(prompt => prompt.title),
    };
  }

  return [
    indexDestinations(bundles.map(bundle => {
      const { categories, titles } = members(bundle.promptIds);
      return {
        id: bundle.id, title: bundle.title, description: bundle.description, featured: bundle.featured,
        kind: "Bundle", href: `/bundles/${encodeURIComponent(bundle.id)}`, categories, tags: categories,
        content: [bundle.author, bundle.workflow, ...(bundle.whenToUse ?? []), ...titles].join("\n"),
      };
    })),
    indexDestinations(workflows.map(workflow => {
      const { categories, titles } = members(workflow.steps.map(step => step.promptId));
      return {
        id: workflow.id, title: workflow.title, description: workflow.description,
        kind: "Workflow", href: `/workflows/${encodeURIComponent(workflow.id)}`, categories, tags: categories,
        content: [...workflow.whenToUse, ...workflow.steps.map(step => step.note), ...titles].join("\n"),
      };
    })),
    indexDestinations(savedWorkflows.map(({ id, workflow }) => {
      const { categories, titles } = members(workflow.steps.map(step => step.promptId));
      return {
        // The saved entry ID distinguishes copies that share a definition ID.
        id, title: workflow.title, description: workflow.description,
        kind: "Saved workflow", href: `/workflows#saved=${encodeURIComponent(id)}`, categories, tags: categories,
        content: [workflow.id, ...workflow.whenToUse, ...workflow.steps.flatMap(step => [step.promptId, step.note]), ...titles].join("\n"),
      };
    })),
    indexDestinations(personalPrompts.map(({ id, prompt }) => ({
      // Saved copies can share a definition ID with each other or the public
      // catalog. Keep their record identities in a separate, local index.
      id, title: prompt.title, description: prompt.description,
      kind: "Personal prompt", href: personalPromptHref(id),
      categories: [prompt.category], tags: prompt.tags,
      content: [prompt.id, prompt.author, prompt.content, ...(prompt.whenToUse ?? []), ...(prompt.examples ?? []),
        ...(prompt.tips ?? []), ...(prompt.variables ?? []).flatMap(variable =>
          [variable.name, variable.label, variable.description ?? "", ...(variable.options ?? [])]),
      ].join("\n"),
    }))),
    community,
  ];
}

export function searchSpotlight(query: string, options: {
  promptsMap: Map<string, Prompt>;
  scorerIndex: ScorerIndex;
  destinations: ReturnType<typeof buildSpotlightDestinations>;
  category?: PromptCategory;
  limit: number;
}): SpotlightResult[] {
  const { category, limit, destinations, promptsMap, scorerIndex } = options;
  const results: SpotlightResult[] = query
    ? searchPrompts(query, { promptsMap, scorerIndex, category, limit })
      .map(({ prompt: item, score }) => ({ item, key: `prompt:${item.id}`, score }))
    : [...promptsMap.values()].filter(item => item.category === category)
      .map(item => ({ item, key: `prompt:${item.id}`, score: 1 }));

  // IDs are local to each catalog. Search each one using its own original
  // slugs, then merge scores with route-specific keys for keyboard selection.
  for (const { documents, index } of destinations) {
    const candidateIds = category
      ? new Set([...documents.values()].filter(doc => doc.categories.includes(category)).map(doc => doc.id))
      : undefined;
    const hits = query ? searchScorerIndex(index, query, { candidateIds, limit })
      : [...(candidateIds ?? [])].map(id => ({ id, score: 1 }));
    for (const hit of hits) {
      const item = documents.get(hit.id)!;
      results.push({ key: item.href, item, score: hit.score });
    }
  }
  if (!query) return results;
  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}

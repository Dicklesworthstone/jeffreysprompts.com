// Regenerate with:
// bun run crates/jfp/tests/fixtures/metadata-reference.ts > crates/jfp/tests/fixtures/metadata-reference.json
// Expected results come from the shared TypeScript implementation.
import { findDuplicateCandidates, suggestPromptMetadata } from "../../../../packages/core/src/prompts/metadata";
import type { Prompt } from "../../../../packages/core/src/prompts/types";

const prompts: Prompt[] = [
  {
    id: "review", title: "01 Code Review", description: "Review café and C++ changes safely",
    content: "Review café C++ changes. Check memory safety, performance, and tests.",
    category: "refactoring", tags: ["review", "perf", "c++"],
  },
  {
    id: "review-copy", title: "01 code-review!", description: "Check memory safety and performance",
    content: "Review cafe\u0301 C++ changes. Check memory safety, performance, and tests.",
    category: "refactoring", tags: ["review", "performance", "safety"],
  },
  {
    id: "tests", title: "02 Test Design", description: "Design C# tests from review findings",
    content: "Check code changes and design C# tests. Cover memory safety and café Unicode input.",
    category: "testing", tags: ["testing", "safety", "analysis", "c#"],
  },
  {
    id: "recipes", title: "03 Dinner Recipes", description: "Plan seasonal vegetarian meals",
    content: "Choose fresh vegetables and plan a nutritious dinner for the family.",
    category: "ideation", tags: ["cooking", "planning"],
  },
  {
    id: "unicode-one", title: "代码审查", description: "检查系统可靠性",
    content: "审查代码并检查边界条件。", category: "refactoring", tags: ["审查"],
  },
  {
    id: "unicode-two", title: "旅行计划", description: "探索新的城市",
    content: "为周末旅行安排酒店和交通。", category: "ideation", tags: ["旅行"],
  },
].map((prompt) => ({
  ...prompt, tags: [...prompt.tags].sort(), author: "Metadata fixture",
  version: "1.0.0", created: "2026-01-01",
} as Prompt)).sort((a, b) => a.title < b.title ? -1 : a.title > b.title ? 1 : a.id.localeCompare(b.id));

function suggest(args: string[], maxTagSuggestions: number, maxSimilar: number, similarityThreshold: number, mappings?: string) {
  const prompt = prompts.find((prompt) => prompt.id === "review")!;
  const output = suggestPromptMetadata(prompt, prompts, {
    maxTagSuggestions, maxSimilar, similarityThreshold, tagMappings: mappings ? JSON.parse(mappings) : undefined,
  });
  return {
    args, mappings,
    expected: {
      promptId: prompt.id, promptTitle: prompt.title,
      suggestions: { tags: output.tags, categories: output.categories, descriptions: output.descriptions },
      similar: output.similar.map(({ prompt, ...match }) => ({ id: prompt.id, title: prompt.title, ...match })),
    },
  };
}

function scan(args: string[], minScore: number, maxPairs: number, mappings?: string) {
  return {
    args, mappings,
    expected: findDuplicateCandidates(prompts, {
      minScore, maxPairs, tagMappings: mappings ? JSON.parse(mappings) : undefined,
    }).map(({ promptA, promptB, ...match }) => ({
      promptA: { id: promptA.id, title: promptA.title },
      promptB: { id: promptB.id, title: promptB.title }, ...match,
    })),
  };
}

const aliases = '{"perf":"performance","PERF":"speed","performance":"speed","analysis":"reasoning"}';
console.log(JSON.stringify({
  prompts,
  cases: [
    suggest(["tags", "suggest", "review"], 6, 5, 0.35),
    suggest(["tags", "suggest", "review", "--limit", "2", "--similar", "2", "--threshold", "0.2"], 2, 2, 0.2, aliases),
    scan(["dedupe", "scan", "--min-score", "0", "--limit", "3"], 0, 3),
    scan(["dedupe", "--min-score", "1", "--limit", "50"], 1, 50, aliases),
  ],
}, null, 2));

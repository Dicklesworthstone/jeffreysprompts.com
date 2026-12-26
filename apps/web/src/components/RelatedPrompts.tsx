"use client";

import { useCallback, useMemo } from "react";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { searchPrompts } from "@jeffreysprompts/core/search/engine";
import { PromptCardPure } from "./PromptCard";
import { useBasket } from "@/hooks/use-basket";
import { useAllRatings } from "@/hooks/useAllRatings";
import { useRegistry } from "@/contexts/registry-context";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";

interface RelatedPromptsProps {
  promptId: string;
  limit?: number;
}

export function RelatedPrompts({ promptId, limit = 4 }: RelatedPromptsProps) {
  const prefersReducedMotion = useReducedMotion();
  const { items, addItem } = useBasket();
  const { summaries: ratingSummaries } = useAllRatings();
  const { prompts, promptsMap, scorerIndex } = useRegistry();
  const basketSet = useMemo(() => new Set(items), [items]);

  const handleAddToBasket = useCallback(
    (prompt: Prompt) => {
      addItem(prompt.id);
    },
    [addItem]
  );
  
  const related = useMemo(() => {
    const current = promptsMap.get(promptId);
    if (!current) return [];

    const query = `${current.title} ${current.description}`.trim();
    const results = searchPrompts(query, {
      limit: prompts.length,
      expandSynonyms: false,
      promptsMap,
      scorerIndex,
    });
    const scoreById = new Map(results.map((result) => [result.prompt.id, result.score]));
    const validScores = results.map((result) => result.score).filter(Number.isFinite);
    const maxScore = validScores.length ? Math.max(1, ...validScores) : 1;
    const currentTags = new Set(current.tags);

    return prompts
      .filter((prompt) => prompt.id !== promptId)
      .map((prompt) => ({
        prompt,
        score: prompt.tags.filter((tag) => currentTags.has(tag)).length * 0.6
          + ((scoreById.get(prompt.id) ?? 0) / maxScore) * 0.4,
      }))
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map((item) => item.prompt);
  }, [promptId, limit, prompts, promptsMap, scorerIndex]);

  if (related.length === 0) return null;

  return (
    <section className="mt-16 lg:mt-24">
      <div className="flex items-center justify-between mb-8">
        <div className="space-y-1">
          <h2 className="text-2xl font-bold tracking-tight">Related Prompts</h2>
          <p className="text-sm font-medium text-neutral-500">You might also find these useful</p>
        </div>
        <span className="px-3 py-1 rounded-full bg-neutral-100 dark:bg-neutral-800 text-xs font-bold uppercase tracking-widest text-neutral-600 dark:text-neutral-400">
          {related.length} Recommendations
        </span>
      </div>
      
      <div className="grid gap-6 sm:grid-cols-2">
        <AnimatePresence mode="popLayout">
          {related.map((prompt, index) => (
            <motion.div
              key={prompt.id}
              layout={!prefersReducedMotion}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95 }}
              transition={{
                duration: 0.5,
                delay: prefersReducedMotion ? 0 : index * 0.1,
                ease: [0.23, 1, 0.32, 1],
              }}
            >
              <PromptCardPure 
                prompt={prompt}
                ratingSummary={ratingSummaries[prompt.id] ?? null}
                inBasket={basketSet.has(prompt.id)}
                onAddToBasket={handleAddToBasket}
                index={index}
              />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </section>
  );
}

export default RelatedPrompts;

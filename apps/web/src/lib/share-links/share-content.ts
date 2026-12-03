import { z } from "zod";
import { getPrompt, type Prompt } from "@jeffreysprompts/core/prompts";
import { getBundle } from "@jeffreysprompts/core/prompts/bundles";
import { getWorkflow } from "@jeffreysprompts/core/prompts/workflows";

export const MAX_COLLECTION_PROMPTS = 50;
export const MAX_COLLECTION_TITLE_LENGTH = 120;

/** A share freezes the ordered selection; prompt text follows the current catalog. */
export const shareCollectionSchema = z.object({
  title: z.string().trim().min(1).max(MAX_COLLECTION_TITLE_LENGTH),
  promptIds: z.array(z.string().trim().min(1).max(200))
    .min(1).max(MAX_COLLECTION_PROMPTS)
    .refine(ids => new Set(ids).size === ids.length, "Each prompt may appear only once."),
}).strict();

export type ShareCollection = z.infer<typeof shareCollectionSchema>;

export interface SharedCollection extends ShareCollection {
  id: string;
  description: string;
  prompts: Prompt[];
}

/** Resolve identical content for both public and password-protected share links. */
export function resolveShareContent(link: {
  contentType: string;
  contentId: string;
  collection?: ShareCollection | null;
}) {
  if (link.contentType === "prompt") return getPrompt(link.contentId) ?? null;
  if (link.contentType === "bundle") return getBundle(link.contentId) ?? null;
  if (link.contentType === "workflow") return getWorkflow(link.contentId) ?? null;
  if (link.contentType !== "collection") return null;

  const parsed = shareCollectionSchema.safeParse(link.collection);
  if (!parsed.success) return null;
  const prompts: Prompt[] = [];
  for (const id of parsed.data.promptIds) {
    const prompt = getPrompt(id);
    // Never present or export a silently truncated collection.
    if (!prompt) return null;
    prompts.push(prompt);
  }
  return {
    id: link.contentId,
    ...parsed.data,
    description: `A shared collection of ${prompts.length} ${prompts.length === 1 ? "prompt" : "prompts"}.`,
    prompts,
  } satisfies SharedCollection;
}

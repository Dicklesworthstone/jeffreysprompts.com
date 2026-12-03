import { z } from "zod";
import { MAX_WORKFLOW_FILE_BYTES, workflowDefinitionSchema, getPrompt, type Prompt } from "@jeffreysprompts/core/prompts";
import { getBundle, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { getWorkflow, type Workflow } from "@jeffreysprompts/core/prompts/workflows";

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

// Reject session inputs and resolved prompt bodies before the canonical schema
// can strip unknown fields. Only the reusable workflow definition is shared.
export const shareWorkflowSchema = z.object({
  ...workflowDefinitionSchema.shape,
  steps: z.array(workflowDefinitionSchema.shape.steps.element.strict()),
}).strict().pipe(workflowDefinitionSchema).refine(
  workflow => new TextEncoder().encode(JSON.stringify(workflow)).byteLength <= MAX_WORKFLOW_FILE_BYTES,
  "Workflow JSON must be 256 KiB or smaller."
);

export type ShareWorkflow = z.infer<typeof shareWorkflowSchema>;

export interface SharedCollection extends ShareCollection {
  id: string;
  description: string;
  prompts: Prompt[];
}

export interface SharedWorkflow extends Workflow {
  prompts: Prompt[];
}

export interface SharedBundle extends Bundle {
  prompts: Prompt[];
}

/** Resolve identical content for both public and password-protected share links. */
export function resolveShareContent(link: {
  contentType: string;
  contentId: string;
  collection?: ShareCollection | null;
  workflow?: ShareWorkflow | null;
}) {
  if (link.contentType === "prompt") return getPrompt(link.contentId) ?? null;
  if (link.contentType === "bundle") {
    const bundle = getBundle(link.contentId);
    if (!bundle?.promptIds.length) return null;
    const prompts: Prompt[] = [];
    for (const id of new Set(bundle.promptIds)) {
      const prompt = getPrompt(id);
      if (!prompt) return null;
      prompts.push(prompt);
    }
    // Resolve the complete authorized catalog together. Keep promptIds intact
    // so repeated members and authored order survive recipient preparation.
    return { ...bundle, prompts } satisfies SharedBundle;
  }
  if (link.contentType === "workflow") {
    const parsed = shareWorkflowSchema.safeParse(link.workflow ?? getWorkflow(link.contentId));
    if (!parsed.success) return null;
    const prompts: Prompt[] = [];
    for (const id of new Set(parsed.data.steps.map(step => step.promptId))) {
      const prompt = getPrompt(id);
      if (!prompt) return null;
      prompts.push(prompt);
    }
    // Preserve every ordered step, including repeated use of the same prompt.
    return { ...parsed.data, prompts } satisfies SharedWorkflow;
  }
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

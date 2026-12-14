"use client";

import { z } from "zod";
import { MAX_WORKFLOW_STEPS } from "@jeffreysprompts/core/prompts";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { shareWorkflowSchema } from "./share-links/share-content";
import { saveWorkflow } from "./workflow-library";

export const WORKFLOW_HANDOFF_KEY = "jfp:workflow-handoff:v1";
export const WORKFLOW_HANDOFF_EVENT = "jfp:workflow-handoff";
export const SAVED_WORKFLOW_LINK_EVENT = "jfp:saved-workflow-link";

const handoffSchema = z.object({
  version: z.literal(1),
  requestId: z.string().uuid(),
  savedWorkflowId: z.string().uuid(),
}).strict();

export type WorkflowHandoff = z.infer<typeof handoffSchema>;

/** Convert the complete public selection, preserving every ordered occurrence. */
export function workflowFromSelection({
  title, description, promptIds, promptsMap, guidance = "", whenToUse = [],
}: {
  title: string;
  description: string;
  promptIds: readonly string[];
  promptsMap: ReadonlyMap<string, Prompt>;
  guidance?: string;
  whenToUse?: readonly string[];
}): Workflow {
  if (!promptIds.length || promptIds.length > MAX_WORKFLOW_STEPS) {
    throw new Error(`Choose between 1 and ${MAX_WORKFLOW_STEPS} prompts to create a workflow.`);
  }
  if (promptIds.some((id) => !promptsMap.has(id))) {
    throw new Error("Some selected prompts are unavailable. Refresh the catalog before creating a workflow.");
  }
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const parsed = shareWorkflowSchema.safeParse({
    id: `custom-${slug || "workflow"}`.slice(0, 100).replace(/-+$/, ""),
    title,
    description,
    steps: promptIds.map((promptId, index) => ({
      id: `step-${index + 1}`, promptId, note: index === 0 ? guidance : "",
    })),
    whenToUse: [...whenToUse],
  });
  if (!parsed.success) {
    throw new Error(`Cannot create this workflow: ${parsed.error.issues[0]?.message ?? "Invalid definition"}`);
  }
  return parsed.data;
}

/**
 * Save first, so a failed navigation cannot lose the selected definition.
 * Only opaque IDs cross the session handoff; prompt data never enters the URL.
 */
export async function handoffWorkflow(workflow: Workflow, navigate: () => void): Promise<void> {
  const saved = await saveWorkflow(workflow);
  const request: WorkflowHandoff = {
    version: 1, requestId: crypto.randomUUID(), savedWorkflowId: saved.id,
  };
  try {
    window.sessionStorage.setItem(WORKFLOW_HANDOFF_KEY, JSON.stringify(request));
  } catch {
    throw new Error("Your workflow was saved in My workflows, but this browser could not open it automatically. Open Workflow Builder and choose it from My workflows.");
  }
  try {
    navigate();
  } catch {
    throw new Error("Your workflow was saved in My workflows, but navigation failed. Open Workflow Builder to continue.");
  }
  // Same-page navigation may not remount the builder. Announce the request
  // only after navigation was accepted, including when already on /workflows.
  window.dispatchEvent(new Event(WORKFLOW_HANDOFF_EVENT));
}

export function readWorkflowHandoff(): WorkflowHandoff | null {
  const raw = window.sessionStorage.getItem(WORKFLOW_HANDOFF_KEY);
  if (raw === null) return null;
  try {
    if (raw.length > 1024) throw new Error("Invalid handoff size");
    return handoffSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("The workflow request could not be read. Your saved workflows are still available in My workflows.");
  }
}

/** Finishing an older request must not clear a newer selection. */
export function finishWorkflowHandoff(requestId: string): void {
  const current = readWorkflowHandoff();
  if (current?.requestId === requestId) window.sessionStorage.removeItem(WORKFLOW_HANDOFF_KEY);
}

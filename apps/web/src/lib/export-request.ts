import { z } from "zod";
import { workflowDefinitionSchema } from "@jeffreysprompts/core/prompts";
import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { generatePromptMarkdown, generateWorkflowMarkdown } from "@jeffreysprompts/core/export/markdown";
import { generateInstallOneLiner, generateSkillMd, generateWorkflowSkillMd } from "@jeffreysprompts/core/export/skill-document";
import { compileWorkflow, parseWorkflowInputs, WorkflowInputError, renderPrompt, validatePromptVariables, type WorkflowInputs } from "@jeffreysprompts/core/template";
import type { Workflow, WorkflowStep } from "@jeffreysprompts/core/prompts/workflows";

export const MAX_EXPORT_IDS = 200;
export const MAX_EXPORT_BYTES = 256 * 1024;
export const MAX_PROMPT_TEXT_BYTES = 200 * 1024;

const promptExportSchema = z.object({
  promptId: z.string().min(1).max(200),
  format: z.enum(["md", "skill", "install"]),
  variables: z.record(
    z.string().min(1).max(100).regex(/^[A-Za-z0-9_]+$/),
    z.string().max(MAX_PROMPT_TEXT_BYTES)
  ).default({}),
  context: z.string().max(MAX_PROMPT_TEXT_BYTES).default(""),
}).strict();

const workflowExportSchema = z.object({
  format: z.enum(["md", "skill"]),
  workflow: workflowDefinitionSchema,
  // Preserve literal dictionary keys; the shared parser validates the complete shape.
  inputs: z.unknown().optional(),
}).strict();

export { workflowDefinitionSchema };

const exportSchema = z.union([promptExportSchema, workflowExportSchema]);

export class ExportError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ExportError";
  }
}

export interface ExportDocument {
  content: string;
  filename: string;
  contentType: string;
}

/** Apply the same UTF-8 limits to pasted text, imported files, and API drafts. */
export function validatePromptDraftSize(
  promptId: string,
  variables: Record<string, string>,
  context: string,
  format: "md" | "skill" | "install" = "md"
): void {
  const encoder = new TextEncoder();
  if (encoder.encode(context).byteLength > MAX_PROMPT_TEXT_BYTES) {
    throw new ExportError("payload_too_large", "Additional context must be 200 KB or smaller.", 413);
  }
  for (const [name, value] of Object.entries(variables)) {
    if (encoder.encode(value).byteLength > MAX_PROMPT_TEXT_BYTES) {
      throw new ExportError("payload_too_large", `Variable ${name} must be 200 KB or smaller.`, 413);
    }
  }
  if (encoder.encode(JSON.stringify({ promptId, format, variables, context })).byteLength > MAX_EXPORT_BYTES) {
    throw new ExportError("payload_too_large", "The combined prompt inputs must be smaller than 256 KB.", 413);
  }
}

/** Validate prepared workflow values and the full browser/API request together. */
export function validateWorkflowDraftSize(
  workflow: Workflow,
  inputs?: unknown,
  format: "md" | "skill" = "md"
): WorkflowInputs {
  let parsed: WorkflowInputs;
  try {
    parsed = parseWorkflowInputs(inputs);
  } catch (error) {
    if (!(error instanceof WorkflowInputError)) throw error;
    throw new ExportError(
      error.code === "inputs_too_large" ? "payload_too_large" : "invalid_inputs",
      error.message,
      error.code === "inputs_too_large" ? 413 : 400
    );
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(inputs === undefined ? { workflow, format } : { workflow, format, inputs: parsed });
  } catch {
    throw new ExportError("bad_request", "Provide a valid workflow definition and inputs.", 400);
  }
  if (new TextEncoder().encode(serialized).byteLength > MAX_EXPORT_BYTES) {
    throw new ExportError("payload_too_large", "The workflow and its inputs must be smaller than 256 KB.", 413);
  }
  return parsed;
}

/** Use the same conservative filenames in browser and server downloads. */
export async function safeExportId(id: string): Promise<string> {
  const safeId = id.replace(/[^a-z0-9-]/gi, "");
  if (safeId) return safeId;
  const digest = await globalThis.crypto.subtle.digest("SHA-1", new TextEncoder().encode(id));
  const suffix = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("").slice(0, 8);
  return `prompt-${suffix}`;
}

/**
 * Validate and compile a draft without network access. Both the API and the
 * browser use this path so offline exports keep the same limits and semantics.
 */
export async function compileExport(
  input: unknown,
  promptsMap?: ReadonlyMap<string, Prompt>
): Promise<ExportDocument> {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new ExportError("bad_request", "Provide a valid prompt or workflow and export format", 400);
  }
  if (new TextEncoder().encode(serialized).byteLength > MAX_EXPORT_BYTES) {
    throw new ExportError("payload_too_large", "Export request must be smaller than 256 KB", 413);
  }

  const parsed = exportSchema.safeParse(input);
  if (!parsed.success) {
    throw new ExportError("bad_request", "Provide a valid prompt or workflow and export format", 400);
  }

  // Browser callers supply the catalog snapshot used to display the prompt.
  // An explicit snapshot is authoritative, including IDs removed from it.
  // API callers continue to resolve against the server's published registry.
  const resolvePrompt = (id: string) => promptsMap ? promptsMap.get(id) : getPrompt(id);

  if ("promptId" in parsed.data) {
    const { promptId, format, variables, context } = parsed.data;
    validatePromptDraftSize(promptId, variables, context, format);
    const prompt = resolvePrompt(promptId);
    if (!prompt) throw new ExportError("not_found", "Prompt not found", 404);

    const validation = validatePromptVariables(prompt, variables);
    if (validation.missing.length || validation.invalid.length) {
      throw new ExportError(
        "invalid_variables",
        "Complete the required fields and select valid options before exporting.",
        400,
        validation
      );
    }

    let rendered = renderPrompt(prompt, variables);
    if (context.trim()) rendered += `\n\n---\n\n**Context:**\n${context}`;
    const compiled = { ...prompt, content: rendered };
    const content = format === "install" ? generateInstallOneLiner(compiled)
      : format === "skill" ? generateSkillMd(compiled) : generatePromptMarkdown(compiled);
    const safeId = await safeExportId(prompt.id);
    return {
      content,
      filename: format === "install" ? `${safeId}.sh`
        : format === "skill" ? `${safeId}.SKILL.md` : `${safeId}.md`,
      contentType: format === "install" ? "text/x-shellscript; charset=utf-8" : "text/markdown; charset=utf-8",
    };
  }

  const { workflow, format, inputs } = parsed.data;
  const missing = [...new Set(workflow.steps.map((step) => step.promptId))]
    .filter((id) => !resolvePrompt(id));
  if (missing.length) {
    throw new ExportError("not_found", "Some workflow prompts are unavailable", 404, { missing });
  }

  let resolveStep: (id: string, step: WorkflowStep) => Prompt | undefined = resolvePrompt;
  if (inputs !== undefined) {
    const values = validateWorkflowDraftSize(workflow, inputs, format);
    const prepared = compileWorkflow(workflow, resolvePrompt, values);
    if (!prepared.ok) {
      throw new ExportError(
        "invalid_workflow_inputs",
        "Complete every workflow step before copying or exporting.",
        400,
        { issues: prepared.issues }
      );
    }
    const byStep = new Map(prepared.steps.map((step) => [step.id, step.prompt]));
    resolveStep = (_id, step) => byStep.get(step.id);
  }

  return {
    content: format === "skill"
      ? generateWorkflowSkillMd(workflow, resolveStep)
      : generateWorkflowMarkdown(workflow, resolveStep),
    filename: format === "skill" ? "SKILL.md" : `${workflow.id}.md`,
    contentType: "text/markdown; charset=utf-8",
  };
}

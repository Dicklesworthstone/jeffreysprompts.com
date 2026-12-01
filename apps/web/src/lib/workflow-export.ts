import { MAX_WORKFLOW_FILE_BYTES } from "@jeffreysprompts/core/prompts";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { compileExport, workflowDefinitionSchema, type ExportDocument } from "./export-request";

export type WorkflowExportFormat = "md" | "skill" | "json";

function validateDefinition(input: unknown): Workflow {
  const result = workflowDefinitionSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid workflow ${issue.path.join(".") || "definition"}: ${issue.message}`);
  }
  return result.data;
}

export async function readWorkflowDefinition(file: File): Promise<Workflow> {
  if (file.size > MAX_WORKFLOW_FILE_BYTES) throw new Error("Workflow JSON must be 256 KiB or smaller.");
  const text = await file.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Choose a file containing valid workflow JSON.");
  }
  return validateDefinition(data);
}

function definitionDocument(workflow: Workflow): ExportDocument {
  const data = validateDefinition(workflow);
  let content = JSON.stringify(data, null, 2) + "\n";
  if (new Blob([content]).size > MAX_WORKFLOW_FILE_BYTES) content = JSON.stringify(data);
  if (new Blob([content]).size > MAX_WORKFLOW_FILE_BYTES) throw new Error("Workflow JSON must be 256 KiB or smaller.");
  return { content, filename: data.id + ".workflow.json", contentType: "application/json" };
}

/** Compile and download the workflow locally, including while offline. */
export async function downloadWorkflow(
  workflow: Workflow,
  format: WorkflowExportFormat,
  promptsMap?: ReadonlyMap<string, Prompt>
): Promise<void> {
  const exported = format === "json" ? definitionDocument(workflow) : await compileExport({ workflow, format }, promptsMap);
  const blob = new Blob([exported.content], { type: exported.contentType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = exported.filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the browser start reading the Blob before releasing its URL.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

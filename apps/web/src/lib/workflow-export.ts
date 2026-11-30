import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { compileExport } from "./export-request";

export type WorkflowExportFormat = "md" | "skill";

/** Compile and download the workflow locally, including while offline. */
export async function downloadWorkflow(
  workflow: Workflow,
  format: WorkflowExportFormat,
  promptsMap?: ReadonlyMap<string, Prompt>
): Promise<void> {
  const exported = await compileExport({ workflow, format }, promptsMap);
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

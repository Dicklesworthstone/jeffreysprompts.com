import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";

export type WorkflowExportFormat = "md" | "skill";

/** Download the server-rendered workflow without sending draft content in a URL. */
export async function downloadWorkflow(
  workflow: Workflow,
  format: WorkflowExportFormat
): Promise<void> {
  const response = await fetch("/api/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workflow, format }),
  });

  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(
      typeof details?.message === "string"
        ? details.message
        : "Could not export the workflow. Please try again."
    );
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const safeId = workflow.id.replace(/[^a-z0-9-]/gi, "") || "workflow";
  link.href = url;
  link.download = format === "skill" ? "SKILL.md" : `${safeId}.md`;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the browser start reading the Blob before releasing its URL.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

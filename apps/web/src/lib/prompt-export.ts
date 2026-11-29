export type PromptExportFormat = "md" | "skill" | "install";

/** Compile the current draft through core's document and shell-safe exporters. */
export async function exportPrompt(
  promptId: string,
  format: PromptExportFormat,
  variables: Record<string, string>,
  context: string
): Promise<string> {
  const response = await fetch("/api/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify({ promptId, format, variables, context }),
  });

  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(
      typeof details?.message === "string"
        ? details.message
        : "Could not export the prompt. Please try again."
    );
  }

  return response.text();
}

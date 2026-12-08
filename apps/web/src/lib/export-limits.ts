export const MAX_EXPORT_BYTES = 256 * 1024;
export const MAX_PROMPT_TEXT_BYTES = 200 * 1024;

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

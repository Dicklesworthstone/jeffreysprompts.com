import { MAX_PROMPT_TEXT_BYTES } from "./export-limits";

/** The same bounded text-file rules apply in the app and standalone reader. */
export function promptTextFileIssue(file: Pick<File, "size" | "type">): string | null {
  if (file.size > MAX_PROMPT_TEXT_BYTES) {
    return "This file exceeds 200 KB. Choose a smaller file or paste a shorter excerpt.";
  }
  if (!file.size) return "This file is empty. Choose a text file with content.";
  if (/^(?:image\/|audio\/|video\/|application\/(?:pdf|zip|gzip|x-7z-compressed|x-rar-compressed)(?:$|;))/i.test(file.type)) {
    return "Choose a UTF-8 text or code file, such as Markdown, JSON, or source code.";
  }
  return null;
}

export async function readPromptTextFile(file: File): Promise<string> {
  const issue = promptTextFileIssue(file);
  if (issue) throw new Error(issue);
  try {
    const buffer = await file.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength > MAX_PROMPT_TEXT_BYTES) throw new Error("Invalid file size");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    // Valid UTF-8 can still contain binary control bytes. Preserve text verbatim.
    if (new Uint8Array(buffer).some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) {
      throw new Error("Binary file");
    }
    return text;
  } catch {
    throw new Error("Could not read this file as UTF-8 text. Choose a text or code file, or paste its contents.");
  }
}

import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { generatePromptMarkdown } from "@jeffreysprompts/core/export/markdown";
import { generateSkillMd } from "@jeffreysprompts/core/export/skill-document";
import { compileExport, ExportError, MAX_EXPORT_IDS, safeExportId } from "./export-request";

export type PromptExportFormat = "md" | "skill" | "install";

/**
 * Only downloads of several files need this, so pages don't load it. Call it when such a
 * download is first offered: later the reader may be offline.
 */
export async function loadZip() {
  return (await import("jszip")).default;
}

/** Compile locally so drafts stay private and exports also work offline. */
export async function exportPrompt(
  prompt: Prompt,
  format: PromptExportFormat,
  variables: Record<string, string>,
  context: string
): Promise<string> {
  const document = await compileExport(
    { promptId: prompt.id, format, variables, context },
    new Map([[prompt.id, prompt]])
  );
  return document.content;
}

/** Export the basket's original templates without depending on the API. */
export async function exportPromptCollection(
  promptIds: string[],
  format: "md" | "skill",
  promptsMap?: ReadonlyMap<string, Prompt>
): Promise<{ blob: Blob; filename: string }> {
  if (!promptIds.length || promptIds.length > MAX_EXPORT_IDS || (format !== "md" && format !== "skill")) {
    throw new ExportError("bad_request", "Choose between 1 and 200 prompts and a supported export format", 400);
  }

  const prompts: Prompt[] = [];
  for (const id of new Set(promptIds)) {
    // A refreshed browser catalog may contain prompts absent from this build.
    // When supplied, it is authoritative even for IDs removed from the catalog.
    const prompt = promptsMap ? promptsMap.get(id) : getPrompt(id);
    if (!prompt) {
      throw new ExportError("not_found", "Some selected prompts are unavailable. Refresh the basket and try again.", 404);
    }
    prompts.push(prompt);
  }

  if (format === "md" && prompts.length === 1) {
    return {
      blob: new Blob([generatePromptMarkdown(prompts[0])], { type: "text/markdown; charset=utf-8" }),
      filename: `${await safeExportId(prompts[0].id)}.md`,
    };
  }

  const zip = new (await loadZip())();
  for (const prompt of prompts) {
    const id = await safeExportId(prompt.id);
    zip.file(format === "skill" ? `${id}/SKILL.md` : `${id}.md`,
      format === "skill" ? generateSkillMd(prompt) : generatePromptMarkdown(prompt));
  }
  return {
    blob: new Blob([await zip.generateAsync({ type: "arraybuffer" })], { type: "application/zip" }),
    filename: format === "skill" ? "skills.zip" : "prompts.zip",
  };
}

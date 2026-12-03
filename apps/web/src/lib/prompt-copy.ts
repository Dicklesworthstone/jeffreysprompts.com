import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import {
  extractVariables,
  getPromptVariables,
  renderPrompt,
  validatePromptVariables,
} from "@jeffreysprompts/core/template";
import { validatePromptDraftSize } from "./export-request";

/** Stored drafts are untrusted and may belong to an older catalog revision. */
export function normalizePromptVariables(prompt: Prompt, stored: unknown): Record<string, string> {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const values = stored as Record<string, unknown>;
  return Object.fromEntries(
    getPromptVariables(prompt)
      .filter(({ name }) => Object.hasOwn(values, name) && typeof values[name] === "string")
      .map(({ name }) => [name, values[name] as string])
  );
}

/**
 * Prepare a quick copy during the click gesture, without network access.
 * A null result hands off to the editor instead of copying an incomplete
 * template. File inputs open the editor so their contents can be reviewed.
 */
export function getPromptCopyContent(prompt: Prompt): string | null {
  const variables = getPromptVariables(prompt);
  if (!variables.length) return prompt.content;

  let values: Record<string, string> = {};
  try {
    const stored = window.localStorage.getItem(`jfp-vars-${prompt.id}`);
    if (stored !== null) values = normalizePromptVariables(prompt, JSON.parse(stored));
  } catch {
    // Blocked storage and corrupt drafts still allow valid authored defaults.
  }

  const placeholders = new Set(extractVariables(prompt.content));
  if (variables.some(({ name, type, default: defaultValue }) =>
    type === "file" ||
    (placeholders.has(name) && !Object.hasOwn(values, name) && defaultValue === undefined)
  )) return null;

  const { missing, invalid } = validatePromptVariables(prompt, values);
  if (missing.length || invalid.length) return null;

  try {
    validatePromptDraftSize(prompt.id, values, "");
  } catch {
    return null;
  }
  return renderPrompt(prompt, values);
}

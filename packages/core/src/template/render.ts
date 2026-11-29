// packages/core/src/template/render.ts
// Variable substitution for templated prompts

import type { Prompt } from "../prompts/types";

/**
 * Apply default values from prompt variables
 */
function applyVariableDefaults(
  prompt: Prompt,
  vars: Record<string, string>
): Record<string, string> {
  const defaults = Object.fromEntries(
    (prompt.variables ?? [])
      .filter((v) => v.default !== undefined)
      .map((v) => [v.name, String(v.default)])
  );
  
  // Variable names are data, including names such as "constructor". Never
  // resolve an unfilled placeholder through Object.prototype.
  const merged: Record<string, string> = Object.assign(Object.create(null), defaults);
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v === "string" && v !== "") {
      merged[k] = v;
    } else if (v === "" && !Object.hasOwn(defaults, k)) {
      merged[k] = v;
    }
  }
  return merged;
}

/**
 * Render a prompt with variable substitution
 * Variables are in {{VARIABLE_NAME}} format (case sensitive, UPPER_SNAKE_CASE)
 */
export function renderPrompt(
  prompt: Prompt,
  vars: Record<string, string> = {}
): string {
  const merged = applyVariableDefaults(prompt, vars);

  return prompt.content.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    const value = merged[key];
    return value !== undefined ? value : match; // Keep placeholder if not provided
  });
}

/**
 * Extract variable names from prompt content
 */
export function extractVariables(content: string): string[] {
  const matches = content.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g);
  return [...new Set([...matches].map((m) => m[1]))];
}

/**
 * Check if a prompt has unfilled required variables
 */
export function getMissingVariables(
  prompt: Prompt,
  vars: Record<string, string>
): string[] {
  const values = applyVariableDefaults(prompt, vars);
  const required = (prompt.variables ?? [])
    .filter((v) => v.required)
    .map((v) => v.name);

  return required.filter((name) => {
    const value = values[name];
    return value === undefined || value.trim() === "";
  });
}

/** Validate the same effective values used by previews and exported prompts. */
export function validatePromptVariables(
  prompt: Prompt,
  vars: Record<string, string>
): { missing: string[]; invalid: Array<{ name: string; message: string }> } {
  const values = applyVariableDefaults(prompt, vars);
  const invalid: Array<{ name: string; message: string }> = [];

  for (const variable of prompt.variables ?? []) {
    const value = values[variable.name];
    if (
      variable.type === "select" &&
      variable.options?.length &&
      value !== undefined &&
      value !== "" &&
      !variable.options.includes(value)
    ) {
      invalid.push({
        name: variable.name,
        message: `${variable.label}: choose one of ${variable.options.join(", ")}`,
      });
    }
  }

  return { missing: getMissingVariables(prompt, vars), invalid };
}

/**
 * Get the default value for a variable
 */
export function getDefaultValue(prompt: Prompt, name: string): string | undefined {
  return prompt.variables?.find((v) => v.name === name)?.default;
}

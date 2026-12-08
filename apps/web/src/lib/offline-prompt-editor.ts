// Bundled for the standalone reader by the web package's build:offline script.
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { getPromptVariables, renderPrompt, validatePromptVariables } from "@jeffreysprompts/core/template";
import { validatePromptDraftSize } from "./export-limits";

export function mountOfflinePromptEditor(
  fields: HTMLElement,
  prompt: Prompt,
  preview: (content: string, issue: string) => void,
) {
  const doc = fields.ownerDocument;
  const values: Record<string, string> = Object.create(null);
  const definitions = getPromptVariables(prompt);
  const context = doc.createElement("textarea");

  function refresh() {
    try {
      validatePromptDraftSize(prompt.id, values, context.value);
    } catch (error) {
      preview("", error instanceof Error ? error.message : "Shorten the prompt inputs.");
      return;
    }
    const { missing, invalid } = validatePromptVariables(prompt, values);
    const requiredLabels = definitions.filter((v) => missing.includes(v.name)).map((v) => v.label);
    const issue = [
      requiredLabels.length ? `Required: ${requiredLabels.join(", ")}.` : "",
      ...invalid.map((field) => field.message),
    ].filter(Boolean).join(" ");
    let result = renderPrompt(prompt, values);
    if (context.value.trim()) result += "\n\n---\n\n**Context:**\n" + context.value;
    preview(result, issue);
  }

  function appendField(label: string, input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
    const wrapper = doc.createElement("div");
    const caption = doc.createElement("label");
    input.id = "offline-input-" + fields.childElementCount;
    caption.htmlFor = input.id;
    caption.textContent = label;
    wrapper.append(caption, input);
    fields.append(wrapper);
  }

  for (const variable of definitions) {
    let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    if (variable.type === "select") {
      const select = doc.createElement("select");
      for (const option of ["", ...(variable.options ?? [])]) {
        const element = doc.createElement("option");
        element.value = option;
        element.textContent = option || "Choose an option";
        select.append(element);
      }
      input = select;
    } else if (variable.type === "multiline" || variable.type === "file") {
      input = doc.createElement("textarea");
      if (variable.type === "file") input.placeholder = "Paste file contents";
    } else {
      input = doc.createElement("input");
      input.type = "text";
    }
    input.value = variable.default ?? "";
    input.required = Boolean(variable.required);
    input.addEventListener("input", () => {
      values[variable.name] = input.value;
      refresh();
    });
    appendField(variable.label + (variable.required ? " (required)" : ""), input);
  }
  context.addEventListener("input", refresh);
  appendField("Additional context", context);
  return refresh;
}

if (typeof window !== "undefined") {
  Object.assign(window, { mountOfflinePromptEditor });
}

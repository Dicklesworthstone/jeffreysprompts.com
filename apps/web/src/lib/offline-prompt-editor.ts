// Bundled for the standalone reader by the web package's build:offline script.
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { generateBundleSkillMd, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { serializeWorkflowDefinition } from "@jeffreysprompts/core/prompts";
import { generatePromptMarkdown, generateBundleMarkdown, generateWorkflowMarkdown } from "@jeffreysprompts/core/export/markdown";
import { generateSkillMd, generateWorkflowSkillMd } from "@jeffreysprompts/core/export/skill-document";
import { compileWorkflow, getPromptVariables, renderPrompt, validatePromptVariables, type WorkflowStepInputs } from "@jeffreysprompts/core/template";
import { validatePromptDraftSize } from "./export-limits";
import { validateWorkflowDraftSize, type ExportDocument } from "./export-request";
import { promptTextFileIssue, readPromptTextFile } from "./prompt-text-file";
import { readSavedWorkflowRecords, SAVED_WORKFLOW_PREFIX } from "./workflow-library-record";
import { readSavedPersonalPromptRecords, PERSONAL_PROMPT_PREFIX, serializePersonalPrompt } from "./personal-prompt-record";
import { communityPrompts, communityPromptToPrompt, getCommunityPromptSourceUrl } from "./swap-meet/data";
import {
  COMMUNITY_BOOKMARK_PREFIX, COMMUNITY_BOOKMARK_CHANGE_EVENT,
  readCommunityBookmarks, writeCommunityBookmark,
} from "./swap-meet/bookmarks";

// Public, published templates travel with the cached helper. They have their
// own namespace and source URLs; never merge them into the curated registry.
export const offlineCommunityPrompts = communityPrompts.map((prompt) => ({
  ...communityPromptToPrompt(prompt), sourceUrl: getCommunityPromptSourceUrl(prompt.id),
}));

type PreparedDocuments = { md: () => ExportDocument; skill: () => ExportDocument };
type Preview = (content: string, issue: string, documents?: PreparedDocuments | null) => void;
type OfflineEditor = (() => void) & { dispose: () => void };
export type OfflineSelection =
  | { kind: "workflow"; record: Workflow }
  | { kind: "bundle"; record: Bundle }
  | { kind: "basket"; record: { title: string; promptIds: string[] | null } };

const errorMessage = (error: unknown) => error instanceof Error ? error.message : "Could not prepare this selection.";
const filenameId = (id: string) => id.replace(/[^a-z0-9-]/gi, "") || "prompt";
const markdownDocument = (content: string, filename: string): ExportDocument => ({
  content, filename, contentType: "text/markdown; charset=utf-8",
});

/** In-memory inputs shared by the single-prompt and ordered-chain editors. */
function createFields(fields: HTMLElement, refresh: () => void) {
  const doc = fields.ownerDocument;
  const pending = new Set<HTMLElement>();
  const errors = new Map<HTMLElement, string>();
  let active = true;
  let serial = 0;

  function appendField(
    container: HTMLElement,
    label: string,
    input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
    change: (value: string) => void,
    canLoadFile: boolean,
  ) {
    const wrapper = doc.createElement("div");
    const caption = doc.createElement("label");
    input.id = "offline-input-" + serial++;
    caption.htmlFor = input.id;
    caption.textContent = label;
    wrapper.append(caption, input);
    container.append(wrapper);
    let request = 0;
    const issue = doc.createElement("p");
    issue.setAttribute("role", "status");

    input.addEventListener("input", () => {
      if (!active) return;
      request++;
      pending.delete(input);
      errors.delete(input);
      issue.textContent = "";
      change(input.value);
      refresh();
    });
    if (!canLoadFile) return;

    const picker = doc.createElement("input");
    picker.type = "file";
    picker.hidden = true;
    picker.setAttribute("aria-label", "Text file for " + label);
    const load = doc.createElement("button");
    load.type = "button";
    load.textContent = "Load text file";
    load.setAttribute("aria-label", "Load text file for " + label);
    load.addEventListener("click", () => picker.click());
    const hint = doc.createElement("small");
    hint.textContent = "UTF-8 text or code, up to 200 KB. File contents stay in this page.";
    wrapper.append(load, picker, hint, issue);
    picker.addEventListener("change", async () => {
      const file = picker.files?.[0];
      picker.value = "";
      if (!active || !file) return;
      const current = ++request;
      pending.delete(input);
      const invalid = promptTextFileIssue(file);
      if (invalid) {
        errors.set(input, invalid);
        issue.textContent = invalid;
        refresh();
        return;
      }
      const initial = input.value;
      errors.delete(input);
      pending.add(input);
      issue.textContent = "Reading file…";
      refresh();
      try {
        const text = await readPromptTextFile(file);
        if (!active || request !== current || input.value !== initial) return;
        input.value = text;
        change(text);
        issue.textContent = "";
      } catch (error) {
        if (!active || request !== current) return;
        const message = errorMessage(error);
        errors.set(input, message);
        issue.textContent = message;
      } finally {
        if (active && request === current) {
          pending.delete(input);
          refresh();
        }
      }
    });
  }

  return {
    prompt(container: HTMLElement, prompt: Prompt, prefix = "") {
      const values: Record<string, string> = Object.create(null);
      const context = doc.createElement("textarea");
      let contextText = "";
      for (const variable of getPromptVariables(prompt)) {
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
        appendField(container, prefix + variable.label + (variable.required ? " (required)" : ""),
          input, (value) => { values[variable.name] = value; },
          variable.type === "file" || variable.type === "multiline");
      }
      appendField(container, prefix + "Additional context", context, (value) => { contextText = value; }, true);
      return { values, get context() { return contextText; } };
    },
    issue: () => pending.size ? "Wait for text files to finish loading." : [...errors.values()].join(" "),
    dispose: () => { active = false; pending.clear(); errors.clear(); },
  };
}

export function mountOfflinePromptEditor(
  fields: HTMLElement, prompt: Prompt, preview: Preview, options: { sourceUrl?: string } = {},
): OfflineEditor {
  const session = createFields(fields, refresh);
  const state = session.prompt(fields, prompt);
  const definitions = getPromptVariables(prompt);
  function refresh() {
    const fileIssue = session.issue();
    if (fileIssue) { preview("", fileIssue); return; }
    try {
      validatePromptDraftSize(prompt.id, state.values, state.context);
      const { missing, invalid } = validatePromptVariables(prompt, state.values);
      const required = definitions.filter((variable) => missing.includes(variable.name)).map((variable) => variable.label);
      const issue = [
        required.length ? `Required: ${required.join(", ")}.` : "",
        ...invalid.map((field) => field.message),
      ].filter(Boolean).join(" ");
      let content = renderPrompt(prompt, state.values);
      if (state.context.trim()) content += "\n\n---\n\n**Context:**\n" + state.context;
      const prepared = { ...prompt, content };
      preview(content, issue, issue ? null : {
        md: () => markdownDocument(generatePromptMarkdown(prepared, options), filenameId(prompt.id) + ".md"),
        skill: () => markdownDocument(generateSkillMd(prepared, options), filenameId(prompt.id) + ".SKILL.md"),
      });
    } catch (error) { preview("", errorMessage(error)); }
  }
  return Object.assign(refresh, { dispose: session.dispose });
}

function workflowFor(selection: OfflineSelection): Workflow {
  const source = selection.kind === "workflow" ? selection.record : {
    id: selection.kind === "bundle" ? selection.record.id : "offline-basket",
    title: selection.record.title,
    description: selection.kind === "bundle" ? selection.record.description : "An ordered selection from My basket.",
    whenToUse: selection.kind === "bundle" ? selection.record.whenToUse ?? [] : [],
    steps: (selection.record.promptIds ?? []).map((promptId, index) => ({
      id: "step-" + (index + 1), promptId, note: "",
    })),
  };
  // Canonical validation also bounds the definition and rejects duplicate step IDs.
  return JSON.parse(serializeWorkflowDefinition(source)) as Workflow;
}

export function offlineWorkflowJson(workflow: Workflow): ExportDocument {
  return {
    content: serializeWorkflowDefinition(workflow),
    filename: filenameId(workflow.id) + ".workflow.json",
    contentType: "application/json; charset=utf-8",
  };
}

/** Export the authored definition, never the temporary prepared inputs. */
export function offlinePersonalPromptJson(prompt: Prompt): ExportDocument {
  return {
    content: serializePersonalPrompt(prompt),
    filename: filenameId(prompt.id) + ".prompt.json",
    contentType: "application/json; charset=utf-8",
  };
}

export function mountOfflineWorkflowEditor(
  fields: HTMLElement,
  selection: OfflineSelection,
  prompts: ReadonlyMap<string, Prompt>,
  preview: Preview,
): OfflineEditor {
  let workflow: Workflow;
  try { workflow = workflowFor(selection); }
  catch (error) {
    return Object.assign(() => preview("", errorMessage(error)), { dispose: () => {} });
  }
  const session = createFields(fields, refresh);
  const states = new Map<string, ReturnType<typeof session.prompt>>();
  workflow.steps.forEach((step, index) => {
    const section = fields.ownerDocument.createElement("fieldset");
    const legend = fields.ownerDocument.createElement("legend");
    const prompt = prompts.get(step.promptId);
    legend.textContent = `Step ${index + 1}: ${prompt?.title ?? step.promptId}`;
    section.append(legend);
    if (step.note) {
      const note = fields.ownerDocument.createElement("p");
      note.textContent = step.note;
      section.append(note);
    }
    if (prompt) states.set(step.id, session.prompt(section, prompt, `Step ${index + 1} `));
    else {
      const missing = fields.ownerDocument.createElement("p");
      missing.textContent = "Unavailable saved prompt: " + step.promptId;
      section.append(missing);
    }
    fields.append(section);
  });

  function refresh() {
    const fileIssue = session.issue();
    if (fileIssue) { preview("", fileIssue); return; }
    try {
      const steps: Record<string, WorkflowStepInputs> = Object.create(null);
      for (const [id, state] of states) steps[id] = { variables: state.values, context: state.context };
      const inputs = validateWorkflowDraftSize(workflow, { steps }, "skill");
      const compiled = compileWorkflow(workflow, (id) => prompts.get(id), inputs);
      if (!compiled.ok) {
        preview("", compiled.issues.map((issue) => issue.message).join(" "));
        return;
      }
      const prepared = compiled.steps.map((step) => step.prompt);
      const resolveStep = (_id: string, _step: unknown, index: number) => prepared[index];
      const md = selection.kind === "bundle"
        ? generateBundleMarkdown(prepared, selection.record)
        : selection.kind === "basket" ? generateBundleMarkdown(prepared, selection.record.title)
          : generateWorkflowMarkdown(workflow, resolveStep);
      preview(md, "", {
        md: () => markdownDocument(md, filenameId(workflow.id) + ".md"),
        skill: () => markdownDocument(selection.kind === "bundle"
          ? generateBundleSkillMd(selection.record, (_id, index) => prepared[index])
          : generateWorkflowSkillMd(workflow, resolveStep), filenameId(workflow.id) + ".SKILL.md"),
      });
    } catch (error) { preview("", errorMessage(error)); }
  }
  return Object.assign(refresh, { dispose: session.dispose });
}

if (typeof window !== "undefined") {
  Object.assign(window, {
    mountOfflinePromptEditor, mountOfflineWorkflowEditor, offlineWorkflowJson,
    readSavedWorkflowRecords, SAVED_WORKFLOW_PREFIX,
    readSavedPersonalPromptRecords, PERSONAL_PROMPT_PREFIX, offlinePersonalPromptJson,
    offlineCommunityPrompts, readCommunityBookmarks, writeCommunityBookmark,
    COMMUNITY_BOOKMARK_PREFIX, COMMUNITY_BOOKMARK_CHANGE_EVENT,
  });
}

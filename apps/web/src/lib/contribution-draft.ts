import { z } from "zod";
import { PromptCategorySchema, PromptSchema, PromptVariableSchema, PromptVariableTypeSchema } from "@jeffreysprompts/core/prompts";
import type { Prompt, PromptVariable } from "@jeffreysprompts/core/prompts/types";
import { extractVariables, formatVariableName } from "@jeffreysprompts/core/template";

export const CONTRIBUTION_DRAFT_KEY = "jfp-contribution-draft";

// Keep incomplete fields and trailing newlines while the author is editing.
// Preview inputs are deliberately absent from this persisted draft.
const variableDraftSchema = z.object({
  name: z.string(),
  label: z.string(),
  type: PromptVariableTypeSchema,
  required: z.boolean(),
  description: z.string(),
  optionsText: z.string(),
  defaultValue: z.string(),
});

const contributionDraftSchema = z.object({
  title: z.string(),
  id: z.string(),
  idTouched: z.boolean(),
  description: z.string(),
  category: PromptCategorySchema,
  tagsInput: z.string(),
  author: z.string(),
  twitter: z.string(),
  content: z.string(),
  whenToUseInput: z.string(),
  tipsInput: z.string(),
  created: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  version: z.string().default("1.0.0"),
  variables: z.array(variableDraftSchema),
  // Keep imported metadata and literal values the form does not edit.
  // Prepared values and context are never part of the reusable definition.
  sourcePrompt: PromptSchema.optional(),
  personalReference: z.object({ id: z.string().uuid(), revision: z.string().uuid() }).strict().optional(),
});

export type ContributionDraft = z.infer<typeof contributionDraftSchema>;
export type ContributionVariableDraft = z.infer<typeof variableDraftSchema>;

export function createContributionDraft(created: string): ContributionDraft {
  return {
    title: "", id: "", idTouched: false, description: "", category: "ideation",
    tagsInput: "", author: "Community", twitter: "", content: "",
    whenToUseInput: "", tipsInput: "", created, version: "1.0.0", variables: [],
  };
}

export function restoreContributionDraft(value: unknown, fallback: ContributionDraft): ContributionDraft {
  const parsed = contributionDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

function variableDraft(variable: PromptVariable): ContributionVariableDraft {
  return {
    name: variable.name, label: variable.label, type: variable.type,
    required: variable.required ?? false, description: variable.description ?? "",
    optionsText: variable.options?.join("\n") ?? "", defaultValue: variable.default ?? "",
  };
}

export function contributionDraftFromPrompt(
  prompt: Prompt,
  personalReference?: ContributionDraft["personalReference"],
): ContributionDraft {
  return {
    ...createContributionDraft(prompt.created),
    id: prompt.id, idTouched: true, title: prompt.title, description: prompt.description,
    category: prompt.category, tagsInput: prompt.tags.join(", "), author: prompt.author,
    twitter: prompt.twitter ?? "", content: prompt.content, version: prompt.version,
    whenToUseInput: prompt.whenToUse?.join("\n") ?? "", tipsInput: prompt.tips?.join("\n") ?? "",
    variables: (prompt.variables ?? []).map(variableDraft),
    sourcePrompt: prompt, personalReference,
  };
}

export function contributionSlug(title: string): string {
  return title.toLowerCase().trim().replace(/['"`]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Round-trip complete imported definitions, including fields outside the editor. */
export function buildContributionPrompt(form: ContributionDraft): Prompt {
  const original = form.sourcePrompt;
  const active = getContributionVariables(form.content, form.variables);
  const activeByName = new Map(active.map((definition) => [definition.name, definition]));
  const originalNames = new Set(original?.variables?.map((variable) => variable.name));
  const originalPlaceholders = new Set(extractVariables(original?.content ?? ""));
  const explicitlyEdited = new Set(form.variables.map((variable) => variable.name));
  const mergeVariable = (definition: ContributionVariableDraft, previous?: PromptVariable) => {
    const built = buildContributionVariables([definition])[0];
    if (!previous) return built;
    const before = variableDraft(previous);
    const next = { ...previous };
    // Editing one input property must not normalize other imported literals.
    if (definition.label !== before.label) next.label = built.label;
    if (definition.description !== before.description) next.description = built.description;
    if (definition.required !== before.required) next.required = built.required;
    if (definition.defaultValue !== before.defaultValue) next.default = built.default;
    if (definition.type !== before.type) next.type = built.type;
    if (definition.optionsText !== before.optionsText || definition.type !== before.type) next.options = built.options;
    return next;
  };
  const variables = [
    ...(original?.variables ?? []).flatMap((previous) => {
      const definition = activeByName.get(previous.name);
      if (definition) return [mergeVariable(definition, previous)];
      // Retain declarations that were already unused in the imported template.
      return originalPlaceholders.has(previous.name) ? [] : [previous];
    }),
    ...active.filter((definition) => !originalNames.has(definition.name)
      && (!originalPlaceholders.has(definition.name) || explicitlyEdited.has(definition.name)))
      .map((definition) => mergeVariable(definition)),
  ];
  const unchangedVariables = original && form.content === original.content
    && JSON.stringify(form.variables) === JSON.stringify((original.variables ?? []).map(variableDraft));
  const lines = (value: string, previous?: string[]) => original && value === (previous?.join("\n") ?? "")
    ? previous : value.split("\n").map((line) => line.trim()).filter(Boolean);
  const text = (value: string, previous?: string) => original && value === previous ? previous : value.trim();
  return {
    ...original,
    id: form.idTouched ? form.id : contributionSlug(form.title),
    title: text(form.title, original?.title), description: text(form.description, original?.description), category: form.category,
    tags: original && form.tagsInput === original.tags.join(", ")
      ? original.tags : [...new Set(form.tagsInput.split(",").map((tag) => tag.trim()).filter(Boolean))],
    author: text(form.author, original?.author), twitter: form.twitter.trim() || undefined,
    version: form.version, created: form.created, content: form.content,
    variables: unchangedVariables ? original?.variables : variables.length ? variables : original?.variables ? [] : undefined,
    whenToUse: lines(form.whenToUseInput, original?.whenToUse),
    tips: lines(form.tipsInput, original?.tips),
  };
}

/** Placeholder order controls the form and output; repeated names share one definition. */
export function getContributionVariables(content: string, saved: ContributionVariableDraft[]): ContributionVariableDraft[] {
  const definitions = new Map(saved.map((variable) => [variable.name, variable]));
  return extractVariables(content).map((name) => definitions.get(name) ?? {
    name,
    label: formatVariableName(name),
    type: "text",
    required: true,
    description: "",
    optionsText: "",
    defaultValue: "",
  });
}

export function buildContributionVariables(drafts: ContributionVariableDraft[]): PromptVariable[] {
  return drafts.map((variable) => ({
    name: variable.name,
    label: variable.label.trim(),
    type: variable.type,
    required: variable.required,
    ...(variable.description.trim() ? { description: variable.description.trim() } : {}),
    ...(variable.defaultValue !== "" ? { default: variable.defaultValue } : {}),
    ...(variable.type === "select" ? {
      options: variable.optionsText.split("\n").map((option) => option.trim()).filter(Boolean),
    } : {}),
  }));
}

export interface ContributionVariableIssue {
  name: string;
  message: string;
}

/** The form also catches unusable select definitions that the structural schema permits. */
export function validateContributionVariables(variables: PromptVariable[]): ContributionVariableIssue[] {
  const issues: ContributionVariableIssue[] = [];
  for (const variable of variables) {
    const parsed = PromptVariableSchema.safeParse(variable);
    if (!parsed.success) {
      issues.push(...parsed.error.issues.map((issue) => ({ name: variable.name, message: issue.message })));
    }
    if (variable.type !== "select") continue;
    const options = variable.options ?? [];
    if (!options.length) {
      issues.push({ name: variable.name, message: "Add at least one choice for this select input." });
    } else if (new Set(options).size !== options.length) {
      issues.push({ name: variable.name, message: "Each select choice must be unique." });
    }
    if (variable.default !== undefined && !options.includes(variable.default)) {
      issues.push({ name: variable.name, message: "The default must exactly match one of the select choices." });
    }
  }
  return issues;
}

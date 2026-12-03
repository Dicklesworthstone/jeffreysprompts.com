import { z } from "zod";
import { PromptCategorySchema, PromptVariableSchema, PromptVariableTypeSchema } from "@jeffreysprompts/core/prompts";
import type { PromptVariable } from "@jeffreysprompts/core/prompts/types";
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
  variables: z.array(variableDraftSchema),
});

export type ContributionDraft = z.infer<typeof contributionDraftSchema>;
export type ContributionVariableDraft = z.infer<typeof variableDraftSchema>;

export function createContributionDraft(created: string): ContributionDraft {
  return {
    title: "", id: "", idTouched: false, description: "", category: "ideation",
    tagsInput: "", author: "Community", twitter: "", content: "",
    whenToUseInput: "", tipsInput: "", created, variables: [],
  };
}

export function restoreContributionDraft(value: unknown, fallback: ContributionDraft): ContributionDraft {
  const parsed = contributionDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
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

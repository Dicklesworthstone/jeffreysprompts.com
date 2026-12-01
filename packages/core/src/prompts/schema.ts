// packages/core/src/prompts/schema.ts
// Zod schema validation for prompts

import { z } from "zod";

export const PromptCategorySchema = z.enum([
  "ideation",
  "documentation",
  "automation",
  "refactoring",
  "testing",
  "debugging",
  "workflow",
  "communication",
]);

export const PromptDifficultySchema = z.enum(["beginner", "intermediate", "advanced"]);

export const PromptVariableTypeSchema = z.enum(["text", "multiline", "select", "file", "path"]);

export const PromptVariableSchema = z.object({
  name: z.string().regex(/^[A-Z0-9_]+$/, "Variable names must be UPPER_SNAKE_CASE"),
  label: z.string().min(1),
  description: z.string().optional(),
  type: PromptVariableTypeSchema,
  required: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  default: z.string().optional(),
});

export const PromptChangeSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/, "Version must be semantic (x.y.z)"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be ISO 8601 (YYYY-MM-DD)"),
  type: z.enum(["improvement", "fix", "breaking"]),
  summary: z.string().min(1),
});

export const PromptSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "ID must be lowercase kebab-case starting with a letter"),
  title: z.string().min(1).max(100),
  description: z.string().min(1).max(200),
  category: PromptCategorySchema,
  tags: z.array(z.string().regex(/^[a-z0-9-]+$/, "Tags must be lowercase kebab-case")).min(1),
  author: z.string().min(1),
  twitter: z.string().regex(/^@[a-zA-Z0-9_]+$/).optional(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  featured: z.boolean().optional(),
  difficulty: PromptDifficultySchema.optional(),
  estimatedTokens: z.number().positive().optional(),
  created: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  updatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  content: z.string().min(20, "Content must be at least 20 characters"),
  variables: z.array(PromptVariableSchema).optional(),
  whenToUse: z.array(z.string()).optional(),
  tips: z.array(z.string()).optional(),
  examples: z.array(z.string()).optional(),
  changelog: z.array(PromptChangeSchema).optional(),
});

export function validatePrompt(prompt: unknown): z.infer<typeof PromptSchema> {
  return PromptSchema.parse(prompt);
}

export function validatePrompts(prompts: unknown[]): z.infer<typeof PromptSchema>[] {
  return prompts.map(validatePrompt);
}

/** Shared wire format of workflow builder files and local CLI workflows. */
export const MAX_WORKFLOW_STEPS = 200;
export const MAX_WORKFLOW_FILE_BYTES = 256 * 1024;
export const workflowDefinitionSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000),
  steps: z.array(z.object({
    id: z.string().min(1).max(100),
    promptId: z.string().min(1).max(200),
    note: z.string().max(4000),
  })).min(1).max(MAX_WORKFLOW_STEPS).refine(
    (steps) => new Set(steps.map((step) => step.id)).size === steps.length,
    { message: "Workflow step IDs must be unique" }
  ),
  whenToUse: z.array(z.string().max(1000)).max(20),
});

import type { Prompt } from "../prompts/types";
import type { Workflow, WorkflowStep } from "../prompts/workflows";
import { renderPrompt, validatePromptVariables } from "./render";
import { getPromptVariables } from "./variables";

/** Values are literal text. File reads and interactive input belong to clients. */
export interface WorkflowStepInputs {
  variables?: Readonly<Record<string, string>>;
  context?: string;
}

/** Step IDs distinguish repeated uses of the same prompt. */
export interface WorkflowInputs {
  variables?: Readonly<Record<string, string>>;
  steps?: Readonly<Record<string, WorkflowStepInputs>>;
}


export const MAX_WORKFLOW_INPUT_BYTES = 256 * 1024;
export const MAX_WORKFLOW_VALUE_BYTES = 200 * 1024;

export class WorkflowInputError extends Error {
  constructor(
    public readonly code: "invalid_inputs" | "inputs_too_large",
    message: string
  ) {
    super(message);
    this.name = "WorkflowInputError";
  }
}

function inputObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkflowInputError("invalid_inputs", label + " must be an object.");
  }
  return value as Record<string, unknown>;
}

function knownInputKeys(value: Record<string, unknown>, names: string[], label: string): void {
  for (const name of Object.keys(value)) {
    if (!names.includes(name)) {
      throw new WorkflowInputError("invalid_inputs", "Unknown " + label + " field: " + name);
    }
  }
}

function inputText(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new WorkflowInputError("invalid_inputs", label + " must be a string.");
  }
  if (new TextEncoder().encode(value).byteLength > MAX_WORKFLOW_VALUE_BYTES) {
    throw new WorkflowInputError("inputs_too_large", label + " must be 200 KiB or smaller.");
  }
  return value;
}

function inputVariables(value: unknown, label: string): Record<string, string> {
  const source = inputObject(value, label);
  const variables: Record<string, string> = Object.create(null);
  for (const [name, content] of Object.entries(source)) {
    if (!/^[A-Za-z0-9_]{1,100}$/.test(name)) {
      throw new WorkflowInputError("invalid_inputs", "Invalid variable name in " + label + ": " + name);
    }
    variables[name] = inputText(content, label + "." + name);
  }
  return variables;
}

/** Parse client input without mutating it or resolving names through prototypes. */
export function parseWorkflowInputs(value: unknown): WorkflowInputs {
  if (value === undefined) return {};
  const source = inputObject(value, "Workflow inputs");
  knownInputKeys(source, ["variables", "steps"], "workflow input");
  const result: WorkflowInputs = Object.create(null);
  if (Object.hasOwn(source, "variables") && source.variables !== undefined) {
    result.variables = inputVariables(source.variables, "variables");
  }
  if (Object.hasOwn(source, "steps") && source.steps !== undefined) {
    const steps: Record<string, WorkflowStepInputs> = Object.create(null);
    for (const [id, raw] of Object.entries(inputObject(source.steps, "steps"))) {
      if (!id.trim() || id.length > 100) {
        throw new WorkflowInputError("invalid_inputs", "Workflow step IDs must be nonempty and at most 100 characters.");
      }
      const step = inputObject(raw, "Step " + id);
      knownInputKeys(step, ["variables", "context"], "step " + id);
      const parsed: WorkflowStepInputs = Object.create(null);
      if (Object.hasOwn(step, "variables") && step.variables !== undefined) {
        parsed.variables = inputVariables(step.variables, "Step " + id + " variables");
      }
      if (Object.hasOwn(step, "context") && step.context !== undefined) {
        parsed.context = inputText(step.context, "Step " + id + " context");
      }
      steps[id] = parsed;
    }
    result.steps = steps;
  }
  // Measure the normalized dictionaries so input objects cannot hide bytes
  // behind an inherited or non-enumerable toJSON hook.
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_WORKFLOW_INPUT_BYTES) {
    throw new WorkflowInputError("inputs_too_large", "Combined workflow inputs must be 256 KiB or smaller.");
  }
  return result;
}

export interface CompiledWorkflowStep extends WorkflowStep {
  prompt: Prompt;
  variables: Record<string, string>;
}

export interface WorkflowCompilationIssue {
  stepId: string;
  promptId?: string;
  code: "invalid_workflow" | "unknown_step" | "missing_prompt" | "invalid_variables" | "invalid_inputs" | "inputs_too_large";
  message: string;
  missing?: string[];
  invalid?: Array<{ name: string; message: string }>;
}

export interface WorkflowCompilation {
  ok: boolean;
  steps: CompiledWorkflowStep[];
  issues: WorkflowCompilationIssue[];
}

/**
 * Compile a complete prompt chain without mutating its definition or catalog.
 * Clients must check ok before copying, writing, or returning the chain.
 * Successful steps are available for previews when another step needs input.
 */
export function compileWorkflow(
  workflow: Workflow,
  resolvePrompt: (promptId: string, step: WorkflowStep) => Prompt | undefined,
  inputs: WorkflowInputs = {}
): WorkflowCompilation {
  const issues: WorkflowCompilationIssue[] = [];
  const steps: CompiledWorkflowStep[] = [];
  try {
    inputs = parseWorkflowInputs(inputs);
  } catch (error) {
    if (!(error instanceof WorkflowInputError)) throw error;
    return { ok: false, steps, issues: [{ stepId: "", code: error.code, message: error.message }] };
  }
  const stepIds = new Set<string>();
  if (!workflow.steps.length) {
    issues.push({
      stepId: "",
      code: "invalid_workflow",
      message: "Add at least one step before preparing this workflow.",
    });
  }
  for (const step of workflow.steps) {
    if (!step.id.trim() || stepIds.has(step.id)) {
      issues.push({
        stepId: step.id,
        promptId: step.promptId,
        code: "invalid_workflow",
        message: "Workflow step IDs must be nonempty and unique.",
      });
    }
    stepIds.add(step.id);
  }
  for (const stepId of Object.keys(inputs.steps ?? {})) {
    if (!stepIds.has(stepId)) {
      issues.push({
        stepId,
        code: "unknown_step",
        message: "Inputs refer to an unknown workflow step: " + stepId,
      });
    }
  }
  if (issues.length) return { ok: false, steps, issues };

  for (const step of workflow.steps) {
    const prompt = resolvePrompt(step.promptId, step);
    if (!prompt) {
      issues.push({
        stepId: step.id,
        promptId: step.promptId,
        code: "missing_prompt",
        message: "Step " + step.id + " uses an unavailable prompt: " + step.promptId,
      });
      continue;
    }

    const definitions = getPromptVariables(prompt);
    const values: Record<string, string> = Object.create(null);
    for (const variable of definitions) {
      if (variable.default !== undefined) values[variable.name] = variable.default;
    }
    const stepInputs = inputs.steps && Object.hasOwn(inputs.steps, step.id)
      ? inputs.steps[step.id] : undefined;
    Object.assign(values, inputs.variables, stepInputs?.variables);

    // Explicit empty values clear an optional authored default. Resolve defaults
    // once so the renderer cannot turn a cleared field back into its default.
    const template: Prompt = {
      ...prompt,
      variables: definitions.map((variable) => ({ ...variable, default: undefined })),
    };
    const validation = validatePromptVariables(template, values);
    if (validation.missing.length || validation.invalid.length) {
      const messages = [
        ...(validation.missing.length
          ? ["Enter a value for " + validation.missing.join(", ") + "."] : []),
        ...validation.invalid.map((issue) => issue.message),
      ];
      issues.push({
        stepId: step.id,
        promptId: step.promptId,
        code: "invalid_variables",
        message: "Step " + step.id + ": " + messages.join(" "),
        ...validation,
      });
      continue;
    }

    let content = renderPrompt(template, values);
    if (stepInputs?.context?.trim()) {
      content += "\n\n---\n\n**Context:**\n" + stepInputs.context;
    }
    steps.push({
      ...step,
      prompt: { ...prompt, variables: definitions, content },
      variables: values,
    });
  }

  return { ok: issues.length === 0, steps, issues };
}

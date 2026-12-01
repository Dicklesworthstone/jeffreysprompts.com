import { closeSync, fstatSync, openSync, readSync } from "fs";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import {
  compileWorkflow,
  getDynamicDefaults,
  getPromptVariables,
  MAX_WORKFLOW_INPUT_BYTES,
  parseWorkflowInputs,
  WorkflowInputError,
  type WorkflowCompilation,
  type WorkflowCompilationIssue,
  type WorkflowInputs,
  type WorkflowStepInputs,
} from "@jeffreysprompts/core/template";
import { promptForVariable, resolveCliTemplate } from "./variables";

export interface WorkflowCompilationOptions {
  inputs?: string;
  fill?: boolean;
}

export class WorkflowPreparationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
    readonly issues?: WorkflowCompilationIssue[]
  ) {
    super(message);
    this.name = "WorkflowPreparationError";
  }
}

function readInputs(path: string): WorkflowInputs {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) throw new Error("Inputs path must be a regular JSON file.");
    if (stats.size > MAX_WORKFLOW_INPUT_BYTES) {
      throw new WorkflowInputError("inputs_too_large", "Workflow input files must be 256 KiB or smaller.");
    }
    const buffer = Buffer.alloc(MAX_WORKFLOW_INPUT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytes = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (bytes === 0) break;
      length += bytes;
    }
    if (length > MAX_WORKFLOW_INPUT_BYTES) {
      throw new WorkflowInputError("inputs_too_large", "Workflow input files must be 256 KiB or smaller.");
    }
    return parseWorkflowInputs(JSON.parse(buffer.subarray(0, length).toString("utf8")));
  } catch (error) {
    throw new WorkflowPreparationError(
      error instanceof WorkflowInputError ? error.code : "invalid_inputs",
      "Cannot read workflow inputs from " + path + ": " + (error instanceof Error ? error.message : String(error))
    );
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/**
 * Prepare CLI-only file paths and terminal answers before invoking the shared
 * literal-value compiler. Each workflow step gets its own editable values.
 */
export async function compileCliWorkflow(
  workflow: Workflow,
  prompts: ReadonlyMap<string, Prompt>,
  options: WorkflowCompilationOptions
): Promise<WorkflowCompilation> {
  const inputs: WorkflowInputs = options.inputs !== undefined ? readInputs(options.inputs) : {};
  // The core checks input shape, duplicate IDs and unknown overrides before it
  // invokes its resolver. Missing prompts here are expected from this preflight.
  const structural = compileWorkflow(workflow, () => undefined, inputs).issues
    .filter((issue) => issue.code !== "missing_prompt");
  if (structural.length) {
    throw new WorkflowPreparationError("workflow_compilation_failed", structural.map((issue) => issue.message).join(" "), 1, structural);
  }

  const preparedPrompts = new Map<string, Prompt>();
  const preparedSteps: Record<string, WorkflowStepInputs> = Object.create(null);
  const issues: WorkflowCompilationIssue[] = [];
  const dynamicDefaults = getDynamicDefaults(process.cwd());

  for (const step of workflow.steps) {
    const source = prompts.get(step.promptId);
    if (!source) continue;
    const prompt = { ...source, variables: getPromptVariables(source) };
    const stepInputs = inputs.steps && Object.hasOwn(inputs.steps, step.id) ? inputs.steps[step.id] : undefined;
    const values: Record<string, string> = Object.assign(Object.create(null), inputs.variables, stepInputs?.variables);

    if (options.fill) {
      for (const variable of prompt.variables) {
        const provided = Object.hasOwn(values, variable.name);
        const dynamicDefault = Object.hasOwn(dynamicDefaults, variable.name) ? dynamicDefaults[variable.name] : undefined;
        const current = provided ? values[variable.name] : variable.default ?? dynamicDefault;
        const missing = current === undefined
          || (variable.required && current.trim() === "")
          || (!provided && current === "");
        const invalid = variable.type === "select" && variable.options?.length
          && current !== undefined && current !== "" && !variable.options.includes(current);
        if (!missing && !invalid) continue;
        if (!process.stdin.isTTY) {
          throw new WorkflowPreparationError(
            "interactive_required",
            "Step " + step.id + " needs " + variable.name + ". Interactive variable entry requires a terminal; provide --inputs <path> instead.",
            2
          );
        }
        try {
          values[variable.name] = await promptForVariable(
            { ...variable, label: step.id + " — " + variable.label },
            current,
            { readFileContents: false }
          );
        } catch (error) {
          const cancelled = error instanceof Error && (
            error.name === "ExitPromptError" || error.message.includes("User force closed")
          );
          throw new WorkflowPreparationError(
            cancelled ? "cancelled" : "variable_error",
            cancelled ? "Workflow input cancelled." : "Step " + step.id + ": " + (error instanceof Error ? error.message : String(error)),
            cancelled ? 130 : 1
          );
        }
      }
    }

    try {
      const prepared = resolveCliTemplate(prompt, values);
      preparedPrompts.set(step.id, prepared.prompt);
      preparedSteps[step.id] = { variables: prepared.variables, context: stepInputs?.context };
    } catch (error) {
      issues.push({
        stepId: step.id, promptId: step.promptId, code: "invalid_variables",
        message: "Step " + step.id + ": " + (error instanceof Error ? error.message : String(error)),
      });
    }
  }

  if (issues.length) {
    throw new WorkflowPreparationError("workflow_compilation_failed", issues.map((issue) => issue.message).join(" "), 1, issues);
  }
  const compiled = compileWorkflow(workflow, (_id, step) => preparedPrompts.get(step.id), { steps: preparedSteps });
  if (!compiled.ok) {
    throw new WorkflowPreparationError(
      "workflow_compilation_failed", compiled.issues.map((issue) => issue.message).join(" "), 1, compiled.issues
    );
  }
  return compiled;
}

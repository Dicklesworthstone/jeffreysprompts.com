import Table from "cli-table3";
import chalk from "chalk";
import { z } from "zod";
import { generateWorkflowMarkdown } from "@jeffreysprompts/core/export/markdown";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow, WorkflowStep } from "@jeffreysprompts/core/prompts/workflows";
import { compileCliWorkflow, WorkflowPreparationError, type WorkflowCompilationOptions } from "../lib/workflow-inputs";
import { loadRegistry, type LoadedRegistry } from "../lib/registry-loader";
import { shouldOutputJson, writeJsonStdout, writeStdout } from "../lib/utils";

interface WorkflowOptions extends WorkflowCompilationOptions {
  json?: boolean;
}

const WorkflowSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  whenToUse: z.array(z.string()),
  steps: z.array(z.object({
    id: z.string().min(1),
    promptId: z.string().min(1),
    note: z.string(),
  })).min(1),
});

export class WorkflowResolutionError extends Error {
  constructor(
    readonly code: "not_found" | "invalid_workflow" | "incomplete_workflow",
    message: string,
    readonly missing?: string[]
  ) {
    super(message);
  }
}

export function findWorkflowDefinition(registry: Pick<LoadedRegistry, "workflows">, id: string): Workflow {
  const workflow = registry.workflows.find((item) => item?.id === id);
  if (!workflow) throw new WorkflowResolutionError("not_found", `Workflow not found: ${id}`);
  return workflow;
}

/** Resolve the entire chain before emitting content or creating export files. */
export function resolveWorkflow(
  registry: Pick<LoadedRegistry, "prompts" | "workflows">,
  id: string
): { workflow: Workflow; promptsMap: Map<string, Prompt> } {
  const candidate = findWorkflowDefinition(registry, id);

  const promptsMap = new Map(registry.prompts.map((prompt) => [prompt.id, prompt]));
  return { workflow: validateWorkflow(candidate, promptsMap), promptsMap };
}

/** Validate a single workflow against the exact catalog that will serve its steps. */
export function validateWorkflow(candidate: Workflow, promptsMap: ReadonlyMap<string, Prompt>): Workflow {
  const parsed = WorkflowSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new WorkflowResolutionError("invalid_workflow", `Workflow has invalid metadata or no steps: ${candidate.id}`);
  }

  const missing = [...new Set(parsed.data.steps
    .filter((step) => !promptsMap.has(step.promptId))
    .map((step) => step.promptId))];
  if (missing.length) {
    throw new WorkflowResolutionError(
      "incomplete_workflow",
      `Workflow contains unavailable prompts: ${missing.join(", ")}`,
      missing
    );
  }
  return parsed.data;
}

async function fail(error: WorkflowResolutionError | WorkflowPreparationError, options: WorkflowOptions): Promise<never> {
  if (shouldOutputJson(options)) {
    await writeJsonStdout({
      error: true, code: error.code, message: error.message,
      ...(error instanceof WorkflowPreparationError ? { issues: error.issues } : { missing: error.missing }),
    });
  } else {
    console.error(chalk.red(error.message));
  }
  process.exit(error instanceof WorkflowPreparationError ? error.exitCode : 1);
}

export async function workflowsCommand(options: WorkflowOptions): Promise<void> {
  const registry = await loadRegistry();
  const parsed = z.array(WorkflowSchema).safeParse(registry.workflows);
  if (!parsed.success) {
    return fail(new WorkflowResolutionError("invalid_workflow", "The registry contains invalid workflow metadata."), options);
  }
  const available = new Set(registry.prompts.map((prompt) => prompt.id));
  const summaries = parsed.data.map((workflow) => ({
    id: workflow.id,
    title: workflow.title,
    description: workflow.description,
    stepCount: workflow.steps.length,
    whenToUse: workflow.whenToUse,
    missing: [...new Set(workflow.steps.filter((step) => !available.has(step.promptId)).map((step) => step.promptId))],
  }));

  if (shouldOutputJson(options)) {
    await writeJsonStdout(summaries, true);
    return;
  }

  const table = new Table({ head: ["ID", "Title", "Steps", "Status"], style: { head: ["cyan"] } });
  for (const workflow of summaries) {
    table.push([
      workflow.id, workflow.title, workflow.stepCount,
      workflow.missing.length ? chalk.yellow(`${workflow.missing.length} prompts unavailable`) : chalk.green("Ready"),
    ]);
  }
  console.log(table.toString());
  console.log(chalk.dim(`\nFound ${summaries.length} workflows. Use "jfp workflow <id>" for the complete prompt chain.`));
}

export async function workflowShowCommand(id: string, options: WorkflowOptions): Promise<void> {
  const registry = await loadRegistry();
  let resolved: ReturnType<typeof resolveWorkflow>;
  try {
    resolved = resolveWorkflow(registry, id);
  } catch (error) {
    if (error instanceof WorkflowResolutionError) return fail(error, options);
    throw error;
  }
  const { workflow, promptsMap } = resolved;
  let compiled: Awaited<ReturnType<typeof compileCliWorkflow>> | undefined;
  if (options.inputs !== undefined || options.fill) {
    try {
      compiled = await compileCliWorkflow(workflow, promptsMap, options);
    } catch (error) {
      if (error instanceof WorkflowPreparationError) return fail(error, options);
      throw error;
    }
  }
  const compiledSteps = compiled ? new Map(compiled.steps.map((step) => [step.id, step.prompt])) : undefined;
  const resolveStep = (promptId: string, step: WorkflowStep) =>
    compiledSteps ? compiledSteps.get(step.id) : promptsMap.get(promptId);

  if (shouldOutputJson(options)) {
    await writeJsonStdout({
      ...workflow,
      ...(compiled ? { compiled: true } : {}),
      steps: compiled?.steps ?? workflow.steps.map((step) => ({ ...step, prompt: promptsMap.get(step.promptId)! })),
    }, true);
    return;
  }

  await writeStdout(generateWorkflowMarkdown(workflow, resolveStep));
  console.log(chalk.dim(`\nExport this chain: jfp export --workflow ${workflow.id}`));
}

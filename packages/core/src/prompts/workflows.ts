// packages/core/src/prompts/workflows.ts
// Curated workflows - sequences of prompts for specific tasks

export interface WorkflowStep {
  id: string;
  promptId: string;
  note: string;
}

export interface Workflow {
  id: string;
  title: string;
  description: string;
  steps: WorkflowStep[];
  whenToUse: string[];
}

export const workflows: Workflow[] = [
  {
    id: "new-feature",
    title: "New Feature Development",
    description: "End-to-end workflow for implementing a new feature",
    whenToUse: [
      "When planning a new product feature",
      "When you need a repeatable prompt chain for delivery",
    ],
    steps: [
      {
        id: "ideate",
        promptId: "idea-wizard",
        note: "Generate and evaluate improvement ideas",
      },
      {
        id: "document",
        promptId: "readme-reviser",
        note: "Update documentation for new feature",
      },
    ],
  },
];

export function getWorkflow(id: string): Workflow | undefined {
  return workflows.find((w) => w.id === id);
}

/** A custom draft may reuse a curated ID. Link to a detail page only when it reproduces the export. */
export function getWorkflowSourceUrl(workflow: Workflow): string {
  const base = "https://jeffreysprompts.com/workflows";
  const curated = getWorkflow(workflow.id);
  if (!curated || curated.title !== workflow.title || curated.description !== workflow.description) return base;
  const sameUses = curated.whenToUse.length === workflow.whenToUse.length
    && curated.whenToUse.every((reason, i) => reason === workflow.whenToUse[i]);
  const sameSteps = curated.steps.length === workflow.steps.length && curated.steps.every((step, i) => {
    const other = workflow.steps[i];
    return step.promptId === other.promptId && step.note === other.note;
  });
  return sameUses && sameSteps ? `${base}/${curated.id}` : base;
}

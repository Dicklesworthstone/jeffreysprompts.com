import type { Prompt } from "../prompts/types";
import type { WorkflowStep } from "../prompts/workflows";
import { getPromptVariables } from "../template/variables";

// JSON strings preserve whitespace and control characters in IDs and values.
// A longer code span keeps authored backticks literal in both export formats.
function code(value: string): string {
  let length = 1;
  for (const match of value.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = "`".repeat(length);
  return fence + value + fence;
}

function literal(value: string): string {
  return code(JSON.stringify(value));
}

function description(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
}

/** Browser-safe metadata shared by workflow Markdown, SKILL.md and MCP resources. */
export function generateWorkflowStepReference(step: WorkflowStep, prompt?: Prompt): string[] {
  const lines = [
    `**Step ID:** ${literal(step.id)}`,
    `**Prompt ID:** \`${step.promptId}\``,
    `**Handoff note:** ${step.note}`,
  ];
  if (!prompt) return lines;

  const variables = getPromptVariables(prompt);
  if (!variables.length) return lines;

  const address = code(`steps[${JSON.stringify(step.id)}].variables`);
  lines.push(
    "",
    `**Inputs:** ${address} (defaults apply before shared \`variables\` and then these overrides; \`""\` clears optional defaults).`,
    ""
  );
  for (const variable of variables) {
    const details = [description(variable.label)];
    if (variable.description) details.push(description(variable.description));
    if (variable.default !== undefined) details.push(`default: ${literal(variable.default)}`);
    if (variable.type === "select" && variable.options?.length) {
      details.push(`choices: ${variable.options.map(literal).join(", ")}`);
    }
    lines.push(
      `- ${code(variable.name)} (${variable.type}, ${variable.required ? "required" : "optional"}): ${details.join("; ")}`
    );
  }
  if (variables.some((variable) => variable.type === "file")) {
    lines.push("", "File inputs: the CLI reads file paths; browser and MCP callers supply literal file contents.");
  }
  return lines;
}

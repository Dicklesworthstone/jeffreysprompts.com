/**
 * Template module
 * Variable substitution and prompt rendering
 */

// Render functions
export {
  renderPrompt,
  extractVariables,
  getMissingVariables,
  validatePromptVariables,
  getDefaultValue,
} from "./render";

// Variable helpers
export {
  getPromptVariables,
  getDynamicDefaults,
  formatVariableName,
  getVariablePlaceholder,
} from "./variables";

// Multi-step prompt compilation with shared and step-specific values.
export { compileWorkflow, parseWorkflowInputs, WorkflowInputError, MAX_WORKFLOW_INPUT_BYTES, MAX_WORKFLOW_VALUE_BYTES } from "./workflow";
export type { WorkflowInputs, WorkflowStepInputs, CompiledWorkflowStep, WorkflowCompilationIssue, WorkflowCompilation } from "./workflow";

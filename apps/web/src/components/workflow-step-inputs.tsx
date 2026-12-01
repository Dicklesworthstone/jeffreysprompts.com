"use client";

import { useCallback, useId, useMemo, useState } from "react";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { compileWorkflow, getPromptVariables, getVariablePlaceholder, type WorkflowInputs } from "@jeffreysprompts/core/template";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PromptTextInput } from "@/components/PromptTextInput";
import { validateWorkflowDraftSize } from "@/lib/export-request";

type StepValues = NonNullable<WorkflowInputs["steps"]>[string];

function ownStep(steps: Readonly<Record<string, StepValues>>, id: string): StepValues | undefined {
  return Object.hasOwn(steps, id) ? steps[id] : undefined;
}

/** Filled values belong to this editing session, independently of the portable template. */
export function useWorkflowPreparation(workflow: Workflow, promptsMap: ReadonlyMap<string, Prompt>) {
  const [values, setValues] = useState<Record<string, StepValues>>(() => Object.create(null));
  const [generation, setGeneration] = useState(0);
  const [readingFields, setReadingFields] = useState<ReadonlySet<string>>(() => new Set());

  // Removed steps must not leak their values into an export request.
  const inputs = useMemo<WorkflowInputs>(() => ({
    steps: Object.fromEntries(workflow.steps.flatMap((step) => {
      const value = ownStep(values, step.id);
      return value ? [[step.id, value]] : [];
    })),
  }), [workflow.steps, values]);

  const compilation = useMemo(
    () => compileWorkflow(workflow, (id) => promptsMap.get(id), inputs),
    [workflow, promptsMap, inputs]
  );
  const sizeError = useMemo(() => {
    try {
      validateWorkflowDraftSize(workflow, inputs, "skill");
      return null;
    } catch (cause) {
      return cause instanceof Error ? cause.message : "Shorten the workflow inputs before exporting.";
    }
  }, [workflow, inputs]);

  const setVariable = useCallback((stepId: string, name: string, value: string) => {
    setValues((current) => {
      const step = ownStep(current, stepId);
      return { ...current, [stepId]: { ...step, variables: { ...step?.variables, [name]: value } } };
    });
  }, []);
  const setContext = useCallback((stepId: string, context: string) => {
    setValues((current) => ({ ...current, [stepId]: { ...ownStep(current, stepId), context } }));
  }, []);
  const onReadStateChange = useCallback((field: string, reading: boolean) => {
    setReadingFields((current) => {
      if (current.has(field) === reading) return current;
      const next = new Set(current);
      if (reading) next.add(field);
      else next.delete(field);
      return next;
    });
  }, []);
  const reset = useCallback(() => {
    setValues(Object.create(null));
    setReadingFields(new Set());
    // Remount file inputs so an old asynchronous read cannot fill a new template.
    setGeneration((current) => current + 1);
  }, []);

  return {
    inputs,
    compilation,
    sizeError,
    readingFiles: readingFields.size > 0,
    canExport: compilation.ok && !sizeError && readingFields.size === 0,
    generation,
    setVariable,
    setContext,
    onReadStateChange,
    reset,
    stepValues: (id: string) => ownStep(inputs.steps ?? {}, id),
  };
}

interface WorkflowStepInputsProps {
  prompt: Prompt;
  stepNumber: number;
  values?: StepValues;
  preview: string;
  messages: string[];
  onVariableChange: (name: string, value: string) => void;
  onContextChange: (context: string) => void;
  onReadStateChange: (field: string, reading: boolean) => void;
}

/** The same typed fields and literal preview for curated and custom workflow steps. */
export function WorkflowStepInputs({
  prompt, stepNumber, values, preview, messages,
  onVariableChange, onContextChange, onReadStateChange,
}: WorkflowStepInputsProps) {
  const prefix = useId();
  const variables = useMemo(() => getPromptVariables(prompt), [prompt]);

  return (
    <details className="mt-4 space-y-4 rounded-lg border border-neutral-200 p-3 dark:border-neutral-700" open={variables.length > 0 || messages.length > 0}>
      <summary className="cursor-pointer text-sm font-medium">Inputs and preview</summary>
      {variables.map((variable) => {
        const id = `${prefix}-${variable.name}`;
        const label = `Step ${stepNumber} ${variable.label}`;
        const value = values?.variables && Object.hasOwn(values.variables, variable.name)
          ? values.variables[variable.name] : variable.default ?? "";
        return (
          <div key={variable.name} className="space-y-2">
            <Label htmlFor={id}>
              {variable.label}{variable.required && <span className="ml-1 text-red-600">(required)</span>}
            </Label>
            {variable.description && <p className="text-xs text-muted-foreground">{variable.description}</p>}
            {variable.type === "file" || variable.type === "multiline" ? (
              <PromptTextInput
                id={id} label={label} value={value}
                onChange={(next) => onVariableChange(variable.name, next)}
                onReadStateChange={onReadStateChange}
                placeholder={variable.type === "file" ? "Paste file contents or load a text file…" : "Enter text for this step…"}
                rows={4}
              />
            ) : variable.type === "select" && variable.options?.length ? (
              <select
                id={id} aria-label={label} aria-required={variable.required}
                value={value} onChange={(event) => onVariableChange(variable.name, event.target.value)}
                className="w-full rounded-lg border border-neutral-200 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
              >
                <option value="">{variable.required ? "Choose an option…" : "No value"}</option>
                {variable.options.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            ) : (
              <Input
                id={id} aria-label={label} aria-required={variable.required}
                value={value} onChange={(event) => onVariableChange(variable.name, event.target.value)}
                placeholder={getVariablePlaceholder(variable.name, variable.type)}
              />
            )}
          </div>
        );
      })}
      <div className="space-y-2">
        <Label htmlFor={`${prefix}-context`}>Additional context for this step</Label>
        <PromptTextInput
          id={`${prefix}-context`} label={`Step ${stepNumber} additional context`}
          value={values?.context ?? ""} onChange={onContextChange}
          onReadStateChange={onReadStateChange}
          placeholder="Paste notes, code, or the previous step’s result…" rows={3}
        />
      </div>
      {messages.length > 0 && (
        <ul role="alert" aria-label={`Step ${stepNumber} input errors`} className="space-y-1 text-sm text-red-600 dark:text-red-400">
          {messages.map((message, index) => <li key={index}>{message}</li>)}
        </ul>
      )}
      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{messages.length ? "Complete inputs to prepare this step" : "Prepared prompt"}</p>
        <pre aria-label={`Prepared prompt for step ${stepNumber}`} className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-neutral-50 p-3 text-sm dark:bg-neutral-950">{preview}</pre>
      </div>
    </details>
  );
}

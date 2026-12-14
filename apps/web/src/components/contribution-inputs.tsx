"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import { getVariablePlaceholder, validatePromptVariables } from "@jeffreysprompts/core/template";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PromptTextInput } from "@/components/PromptTextInput";
import { compileExport, ExportError, type ExportDocument } from "@/lib/export-request";
import type { ContributionVariableDraft, ContributionVariableIssue } from "@/lib/contribution-draft";

const selectClassName = "w-full rounded-lg border border-neutral-200 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900";

export function ContributionVariableEditor({ variables, issues, onChange }: {
  variables: ContributionVariableDraft[];
  issues: ContributionVariableIssue[];
  onChange: (variable: ContributionVariableDraft) => void;
}) {
  return (
    <section id="prompt-variables" aria-labelledby="prompt-variables-heading" className="space-y-4 border-t pt-6">
      <h3 id="prompt-variables-heading" className="font-semibold">Prompt variables</h3>
      <p className="text-sm text-muted-foreground">
        Add a placeholder such as <code>{"{{PROJECT_NAME}}"}</code> to the prompt content, then define its input here.
        Use uppercase letters, numbers, and underscores for names. Defaults are included in the submitted prompt.
      </p>
      {variables.map((variable) => {
        const prefix = "definition-" + variable.name;
        const errors = issues.filter((issue) => issue.name === variable.name);
        const update = (changes: Partial<ContributionVariableDraft>) => onChange({ ...variable, ...changes });
        return (
          <fieldset key={variable.name} className="space-y-4 rounded-lg border p-4">
            <legend className="px-2 text-sm font-mono">{"{{" + variable.name + "}}"}</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor={prefix + "-label"}>Label</Label>
                <Input id={prefix + "-label"} aria-label={"Label for " + variable.name}
                  value={variable.label} onChange={(event) => update({ label: event.target.value })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor={prefix + "-type"}>Input type</Label>
                <select id={prefix + "-type"} aria-label={"Input type for " + variable.name}
                  className={selectClassName} value={variable.type}
                  onChange={(event) => update({ type: event.target.value as ContributionVariableDraft["type"] })}>
                  <option value="text">Text</option>
                  <option value="multiline">Multiple lines</option>
                  <option value="select">Select a choice</option>
                  <option value="file">File contents</option>
                  <option value="path">File or folder path</option>
                </select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor={prefix + "-description"}>Description (optional)</Label>
              <Input id={prefix + "-description"} aria-label={"Description for " + variable.name}
                value={variable.description} onChange={(event) => update({ description: event.target.value })} />
            </div>
            {variable.type === "select" && (
              <div className="space-y-2">
                <Label htmlFor={prefix + "-options"}>Choices (one per line)</Label>
                <Textarea id={prefix + "-options"} aria-label={"Choices for " + variable.name}
                  value={variable.optionsText} rows={3} onChange={(event) => update({ optionsText: event.target.value })} />
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor={prefix + "-default"}>Default value (optional)</Label>
              <Textarea id={prefix + "-default"} aria-label={"Default value for " + variable.name}
                value={variable.defaultValue} rows={variable.type === "multiline" || variable.type === "file" ? 3 : 2}
                onChange={(event) => update({ defaultValue: event.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" aria-label={"Required input for " + variable.name}
                checked={variable.required} onChange={(event) => update({ required: event.target.checked })} />
              Required input
            </label>
            {errors.length > 0 && (
              <ul role="alert" className="space-y-1 text-sm text-red-600 dark:text-red-400">
                {errors.map((issue, index) => <li key={index}>{issue.message}</li>)}
              </ul>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}

/** Example values live only here; the authoring draft never receives them. */
export function ContributionPreparationPreview({ prompt }: { prompt: Prompt | null }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [context, setContext] = useState("");
  const [format, setFormat] = useState<"md" | "skill">("md");
  const [readingFields, setReadingFields] = useState<ReadonlySet<string>>(() => new Set());
  const request = useMemo(() => prompt ? {
    promptId: prompt.id,
    format,
    variables: Object.fromEntries((prompt.variables ?? []).flatMap((variable) =>
      Object.hasOwn(values, variable.name) ? [[variable.name, values[variable.name]]] : []
    )),
    context,
  } : null, [prompt, values, context, format]);
  const [compiled, setCompiled] = useState<{
    request: NonNullable<typeof request>;
    document?: ExportDocument;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!prompt || !request) return;
    let active = true;
    void compileExport(request, new Map([[prompt.id, prompt]]), { sourceUrl: "https://jeffreysprompts.com/contribute" }).then((document) => {
      if (active) setCompiled({ request, document });
    }).catch((cause: unknown) => {
      let message = cause instanceof Error ? cause.message : "Unable to prepare this prompt.";
      if (cause instanceof ExportError && cause.code === "invalid_variables") {
        const { missing, invalid } = validatePromptVariables(prompt, request.variables);
        const labels = missing.map((name) => prompt.variables?.find((variable) => variable.name === name)?.label ?? name);
        message = [labels.length ? "Required inputs: " + labels.join(", ") + "." : "", ...invalid.map((issue) => issue.message)]
          .filter(Boolean).join(" ");
      }
      if (active) setCompiled({ request, error: message });
    });
    return () => { active = false; };
  }, [prompt, request]);

  const onReadStateChange = useCallback((field: string, reading: boolean) => {
    setReadingFields((current) => {
      if (current.has(field) === reading) return current;
      const next = new Set(current);
      if (reading) next.add(field);
      else next.delete(field);
      return next;
    });
  }, []);
  // Do not expose an earlier successful export while new inputs are compiling.
  const result = compiled?.request === request ? compiled : null;
  const reading = readingFields.size > 0;
  const formatLabel = format === "skill" ? "SKILL.md" : "Markdown";

  function downloadPrepared() {
    if (!result?.document || reading) return;
    const document = result.document;
    const url = URL.createObjectURL(new Blob([document.content], { type: document.contentType }));
    const link = window.document.createElement("a");
    link.href = url;
    link.download = document.filename;
    window.document.body.appendChild(link);
    try { link.click(); }
    finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Try your prompt</CardTitle>
          {result?.document && !reading && (
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton text={result.document.content} variant="inline" label={"Copy prepared " + formatLabel} showPreview={false} />
              <Button variant="outline" size="sm" onClick={downloadPrepared}>Download prepared {formatLabel}</Button>
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Test the same preparation used for prompt exports. These example values and context stay in this session;
          your downloaded JSON and GitHub submission contain the reusable definition.
        </p>
        {!prompt ? <p className="text-sm">Complete the prompt details and variable definitions to try it here.</p> : (
          <>
            <div className="space-y-2">
              <Label htmlFor="preview-format">Prepared format</Label>
              <select id="preview-format" className={selectClassName} value={format}
                onChange={(event) => setFormat(event.target.value as "md" | "skill")}>
                <option value="md">Markdown</option>
                <option value="skill">SKILL.md</option>
              </select>
            </div>
            {(prompt.variables ?? []).map((variable) => {
              const id = "preview-" + variable.name;
              const value = Object.hasOwn(values, variable.name) ? values[variable.name] : variable.default ?? "";
              const update = (next: string) => setValues((current) => ({ ...current, [variable.name]: next }));
              return (
                <div key={variable.name + ":" + variable.type} className="space-y-2">
                  <Label htmlFor={id}>{variable.label}{variable.required ? " (required)" : ""}</Label>
                  {variable.description && <p className="text-xs text-muted-foreground">{variable.description}</p>}
                  {variable.type === "file" || variable.type === "multiline" ? (
                    <PromptTextInput id={id} label={"Preview " + variable.label} value={value}
                      onChange={update} onReadStateChange={onReadStateChange} rows={3}
                      placeholder={getVariablePlaceholder(variable.name, variable.type)} />
                  ) : variable.type === "select" ? (
                    <select id={id} aria-label={"Preview " + variable.label} aria-required={variable.required}
                      className={selectClassName} value={value} onChange={(event) => update(event.target.value)}>
                      <option value="">{variable.default ? "Use default: " + variable.default : "Choose an option…"}</option>
                      {variable.options?.map((option) => <option key={option} value={option}>{option}</option>)}
                    </select>
                  ) : (
                    <Input id={id} aria-label={"Preview " + variable.label} aria-required={variable.required}
                      value={value} onChange={(event) => update(event.target.value)}
                      placeholder={getVariablePlaceholder(variable.name, variable.type)} />
                  )}
                </div>
              );
            })}
            <div className="space-y-2">
              <Label htmlFor="preview-context">Additional context for this preview</Label>
              <PromptTextInput id="preview-context" label="Preview additional context" value={context}
                onChange={setContext} onReadStateChange={onReadStateChange} rows={3} />
            </div>
            {reading && <p role="status" className="text-sm">Reading preview file…</p>}
            {!result && <p role="status" className="text-sm">Preparing preview…</p>}
            {result?.error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{result.error}</p>}
            {result?.document && (
              <pre aria-label={"Prepared " + formatLabel + " preview"} className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-4 text-xs font-mono">
                {result.document.content}
              </pre>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

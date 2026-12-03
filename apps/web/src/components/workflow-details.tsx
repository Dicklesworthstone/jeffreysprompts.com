"use client";

import Link from "next/link";
import { useLocale } from "next-intl";
import { useState } from "react";
import { Download, FileText } from "lucide-react";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { useRegistry } from "@/contexts/registry-context";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { localizeHref } from "@/i18n/config";
import { copyTextPromiseToClipboard } from "@/lib/clipboard";
import { compileExport } from "@/lib/export-request";
import { trackHistoryView } from "@/lib/history/client";
import { downloadWorkflow, type WorkflowExportFormat } from "@/lib/workflow-export";
import { WorkflowStepInputs, useWorkflowPreparation } from "@/components/workflow-step-inputs";

export function WorkflowDetails({
  workflow: initialWorkflow,
  workflowId = initialWorkflow?.id ?? "",
  showOverview = false,
  promptSnapshot,
  copyLabel = "Copy as Markdown",
}: {
  workflow?: Workflow;
  workflowId?: string;
  showOverview?: boolean;
  /** Authorized shared definitions use their own prompts, independently of the local catalog. */
  promptSnapshot?: ReadonlyMap<string, Prompt>;
  copyLabel?: string;
}) {
  const { promptsMap, workflowsMap, source, initialized } = useRegistry();
  const workflow = promptSnapshot ? initialWorkflow : source === "embedded"
    ? initialWorkflow ?? workflowsMap.get(workflowId)
    : workflowsMap.get(workflowId);

  if (!workflow) {
    return (
      <p role="status" className="text-muted-foreground">
        {initialized ? "This workflow is unavailable in the current catalog." : "Loading workflow…"}
      </p>
    );
  }

  return <PreparedWorkflowDetails key={workflow.id} workflow={workflow} promptsMap={promptSnapshot ?? promptsMap} showOverview={showOverview} copyLabel={copyLabel} trackCatalogHistory={promptSnapshot === undefined} />;
}

function PreparedWorkflowDetails({
  workflow, promptsMap, showOverview, copyLabel, trackCatalogHistory,
}: { workflow: Workflow; promptsMap: ReadonlyMap<string, Prompt>; showOverview: boolean; copyLabel: string; trackCatalogHistory: boolean }) {
  const locale = useLocale();
  const [exporting, setExporting] = useState(false);
  const { success, error } = useToast();
  const preparation = useWorkflowPreparation(workflow, promptsMap);
  const hasUnavailableSteps = workflow.steps.some((step) => !promptsMap.has(step.promptId));

  const handleDownload = async (format: WorkflowExportFormat) => {
    if (exporting || (format !== "json" && !preparation.canExport)) return;
    setExporting(true);
    try {
      if (format === "json") await downloadWorkflow(workflow, format, promptsMap);
      else await downloadWorkflow(workflow, format, promptsMap, preparation.inputs);
      const messages = { skill: "SKILL.md is ready to install", md: "Markdown is ready to use", json: "Editable JSON is ready" };
      success("Workflow downloaded", messages[format]);
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again");
    } finally {
      setExporting(false);
    }
  };

  const handleCopy = async () => {
    if (exporting || !preparation.canExport) return;
    setExporting(true);
    try {
      const result = await copyTextPromiseToClipboard(
        compileExport({ workflow, format: "md", inputs: preparation.inputs }, promptsMap).then((document) => document.content)
      );
      if (result.success) {
        success("Copied workflow", `${workflow.steps.length} steps copied`);
        if (trackCatalogHistory) trackHistoryView({ resourceType: "workflow", resourceId: workflow.id, source: "workflow_copy" });
      } else {
        error("Failed to copy", "Please try again");
      }
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      {showOverview && (
        <>
          <header className="space-y-2">
            <h1 className="text-3xl font-bold">{workflow.title}</h1>
            <p className="text-muted-foreground">{workflow.description}</p>
          </header>
          {workflow.whenToUse.length > 0 && (
            <section>
              <h2 className="mb-2 text-lg font-semibold">When to use this workflow</h2>
              <ul className="list-disc space-y-1 ps-6">
                {workflow.whenToUse.map((reason, index) => <li key={index}>{reason}</li>)}
              </ul>
            </section>
          )}
          <h2 className="text-lg font-semibold">Steps</h2>
        </>
      )}
      <ol className="list-decimal space-y-4 ps-6">
        {workflow.steps.map((step, index) => {
          const prompt = promptsMap.get(step.promptId);
          return (
            <li key={step.id} className="ps-1">
              {prompt ? (
                <Link href={localizeHref(locale, `/prompts/${prompt.id}`)} className="font-medium underline underline-offset-4">
                  {prompt.title}
                </Link>
              ) : <span>{step.promptId} — Unavailable in this catalog</span>}
              <p className="mt-1 text-sm text-muted-foreground">{step.note}</p>
              {prompt && (
                <WorkflowStepInputs
                  key={preparation.generation}
                  prompt={prompt}
                  stepNumber={index + 1}
                  values={preparation.stepValues(step.id)}
                  preview={preparation.compilation.steps.find((compiled) => compiled.id === step.id)?.prompt.content ?? prompt.content}
                  messages={preparation.compilation.issues.filter((issue) => issue.stepId === step.id).map((issue) => issue.message)}
                  onVariableChange={(name, value) => preparation.setVariable(step.id, name, value)}
                  onContextChange={(value) => preparation.setContext(step.id, value)}
                  onReadStateChange={preparation.onReadStateChange}
                />
              )}
            </li>
          );
        })}
      </ol>
      {preparation.sizeError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{preparation.sizeError}</p>}
      {!hasUnavailableSteps && !preparation.compilation.ok && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">Complete the highlighted step inputs before copying or downloading the prepared workflow.</p>
      )}
      {preparation.readingFiles && <p role="status" className="text-sm text-muted-foreground">Reading step files… Copy and document downloads will be available when reading finishes.</p>}
      {hasUnavailableSteps && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          Some steps are unavailable in this catalog. Download editable JSON to keep the workflow and update its prompt references.
        </p>
      )}
      <div className="flex flex-wrap gap-2 pt-2">
        <Button variant="outline" onClick={() => handleDownload("json")} size="sm" disabled={exporting}>
          <Download className="w-4 h-4 mr-2" />
          Download editable JSON
        </Button>
        <Button onClick={handleCopy} size="sm" disabled={exporting || !preparation.canExport}>
          <FileText className="w-4 h-4 mr-2" />
          {copyLabel}
        </Button>
        <Button variant="outline" onClick={() => handleDownload("md")} size="sm" disabled={exporting || !preparation.canExport}>
          <Download className="w-4 h-4 mr-2" />
          Download Markdown
        </Button>
        <Button variant="outline" onClick={() => handleDownload("skill")} size="sm" disabled={exporting || !preparation.canExport}>
          <Download className="w-4 h-4 mr-2" />
          Download SKILL.md
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Filled values are used for copy and document downloads in this session. Editable JSON saves the reusable steps and notes.
      </p>
      {Object.keys(preparation.inputs.steps ?? {}).length > 0 && (
        <Button type="button" variant="ghost" size="sm" onClick={preparation.reset} disabled={exporting}>Reset filled values</Button>
      )}
    </div>
  );
}

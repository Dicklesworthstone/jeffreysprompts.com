"use client";

import Link from "next/link";
import { useLocale } from "next-intl";
import { useState } from "react";
import { Download, FileText } from "lucide-react";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { useRegistry } from "@/contexts/registry-context";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { localizeHref } from "@/i18n/config";
import { copyTextPromiseToClipboard } from "@/lib/clipboard";
import { compileExport } from "@/lib/export-request";
import { trackHistoryView } from "@/lib/history/client";
import { downloadWorkflow, type WorkflowExportFormat } from "@/lib/workflow-export";

export function WorkflowDetails({ workflow }: { workflow: Workflow }) {
  const locale = useLocale();
  const { promptsMap } = useRegistry();
  const [exporting, setExporting] = useState(false);
  const { success, error } = useToast();
  const hasUnavailableSteps = workflow.steps.some((step) => !promptsMap.has(step.promptId));

  const handleDownload = async (format: WorkflowExportFormat) => {
    if (exporting) return;
    setExporting(true);
    try {
      await downloadWorkflow(workflow, format, promptsMap);
      success("Workflow downloaded", format === "skill" ? "SKILL.md is ready to install" : "Markdown is ready to use");
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again");
    } finally {
      setExporting(false);
    }
  };

  const handleCopy = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await copyTextPromiseToClipboard(
        compileExport({ workflow, format: "md" }, promptsMap).then((document) => document.content)
      );
      if (result.success) {
        success("Copied workflow", `${workflow.steps.length} steps copied`);
        trackHistoryView({ resourceType: "workflow", resourceId: workflow.id, source: "workflow_copy" });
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
      <ol className="list-decimal space-y-4 ps-6">
        {workflow.steps.map((step) => {
          const prompt = promptsMap.get(step.promptId);
          return (
            <li key={step.id} className="ps-1">
              {prompt ? (
                <Link href={localizeHref(locale, `/prompts/${prompt.id}`)} className="font-medium underline underline-offset-4">
                  {prompt.title}
                </Link>
              ) : <span>{step.promptId} — Unavailable in this catalog</span>}
              <p className="mt-1 text-sm text-muted-foreground">{step.note}</p>
            </li>
          );
        })}
      </ol>
      {hasUnavailableSteps && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          Some steps are unavailable in this catalog. This workflow can be exported when all prompts are available.
        </p>
      )}
      <div className="flex flex-wrap gap-2 pt-2">
        <Button onClick={handleCopy} size="sm" disabled={exporting || hasUnavailableSteps}>
          <FileText className="w-4 h-4 mr-2" />
          Copy as Markdown
        </Button>
        <Button variant="outline" onClick={() => handleDownload("md")} size="sm" disabled={exporting || hasUnavailableSteps}>
          <Download className="w-4 h-4 mr-2" />
          Download Markdown
        </Button>
        <Button variant="outline" onClick={() => handleDownload("skill")} size="sm" disabled={exporting || hasUnavailableSteps}>
          <Download className="w-4 h-4 mr-2" />
          Download SKILL.md
        </Button>
      </div>
    </div>
  );
}

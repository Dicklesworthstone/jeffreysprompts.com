"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Copy, Download, Package } from "lucide-react";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { generateBundleSkillMd, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { generateBundleMarkdown, generatePromptMarkdown } from "@jeffreysprompts/core/export/markdown";
import { generateSkillMd } from "@jeffreysprompts/core/export/skill-document";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { WorkflowStepInputs, useWorkflowPreparation } from "@/components/workflow-step-inputs";
import { copyToClipboard } from "@/lib/clipboard";
import { MAX_EXPORT_IDS, safeExportId } from "@/lib/export-request";
import { loadZip } from "@/lib/prompt-export";

export interface PromptCollectionPreparationProps {
  promptIds: readonly string[];
  promptsMap: ReadonlyMap<string, Prompt>;
  title: string;
  exportId?: string;
  bundle?: Bundle;
  copyLabel?: string;
  /** Public source for a single prompt supplied outside the curated registry. */
  sourceUrl?: string;
  /** Keep session state mounted while a dialog container opens and closes. */
  renderContainer?: (content: ReactNode) => ReactNode;
}

/** Prepare one authorized selection locally, independently of reusable templates. */
export function PromptCollectionPreparation(props: PromptCollectionPreparationProps) {
  const identity = JSON.stringify([props.exportId, props.bundle?.id, props.title, props.promptIds, props.sourceUrl]);
  return <PreparedCollection key={identity} {...props} />;
}

type DownloadFormat = "md" | "skill" | "md-files" | "skill-files";

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function PreparedCollection({
  promptIds, promptsMap, title, exportId, bundle, copyLabel, sourceUrl, renderContainer,
}: PromptCollectionPreparationProps) {
  const { success, error } = useToast();
  const [busy, setBusy] = useState(false);
  const workflow = useMemo<Workflow>(() => ({
    id: "prepared-collection",
    title,
    description: bundle?.description ?? "",
    steps: promptIds.map((promptId, index) => ({ id: `prompt-${index + 1}`, promptId, note: "" })),
    whenToUse: [],
  }), [title, bundle?.description, promptIds]);
  const preparation = useWorkflowPreparation(workflow, promptsMap);
  const prepared = preparation.compilation.steps.map((step) => step.prompt);
  const byStep = new Map(preparation.compilation.steps.map((step) => [step.id, step.prompt]));
  const single = !bundle && promptIds.length === 1;
  const selectionError = !promptIds.length || promptIds.length > MAX_EXPORT_IDS
    ? "Choose between 1 and 200 prompts to prepare."
    : bundle && (bundle.promptIds.length !== promptIds.length || bundle.promptIds.some((id, index) => id !== promptIds[index]))
      ? "The bundle selection has changed. Reload it before preparing a download."
      : null;
  const canExport = preparation.canExport && !selectionError;
  const offersZip = promptIds.length > 1;
  useEffect(() => {
    if (offersZip) loadZip().catch(() => {});
  }, [offersZip]);
  const unavailable = promptIds.filter((id) => !promptsMap.has(id));

  const markdown = () => single
    ? generatePromptMarkdown(prepared[0], { sourceUrl })
    : generateBundleMarkdown(prepared, bundle ?? title);

  async function handleCopy() {
    if (busy || !canExport) return;
    setBusy(true);
    try {
      const result = await copyToClipboard(single ? prepared[0].content : markdown());
      if (result.success) success("Prepared content copied", title);
      else error("Copy failed", "Please try again.");
    } catch (cause) {
      error("Copy failed", cause instanceof Error ? cause.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDownload(format: DownloadFormat) {
    if (busy || !canExport) return;
    setBusy(true);
    try {
      const id = await safeExportId(exportId ?? bundle?.id ?? (single ? prepared[0].id : "prompt-collection"));
      if (format === "md-files" || format === "skill-files") {
        const zip = new (await loadZip())();
        // Number entries in selection order so repeats and sanitized names never collide.
        const width = String(prepared.length).length;
        for (const [index, prompt] of prepared.entries()) {
          const name = `${String(index + 1).padStart(width, "0")}-${await safeExportId(prompt.id)}`;
          zip.file(format === "md-files" ? `${name}.md` : `${name}/SKILL.md`,
            format === "md-files" ? generatePromptMarkdown(prompt) : generateSkillMd(prompt));
        }
        const blob = new Blob([await zip.generateAsync({ type: "arraybuffer" })], { type: "application/zip" });
        download(blob, `${id}-prepared-${format === "md-files" ? "markdown" : "skills"}.zip`);
      } else {
        const content = format === "md" ? markdown()
          : bundle ? generateBundleSkillMd(bundle, (_promptId, index) => prepared[index])
            : generateSkillMd(prepared[0], { sourceUrl });
        download(new Blob([content], { type: "text/markdown; charset=utf-8" }),
          `${id}-prepared.${format === "skill" ? "SKILL.md" : "md"}`);
      }
      success("Prepared content downloaded", title);
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const content = (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Fill the inputs and add context for this session. These values stay in this tab until you copy or download the prepared content.
      </p>
      <ol className="space-y-5">
        {workflow.steps.map((step, index) => {
          const prompt = promptsMap.get(step.promptId);
          return (
            <li key={step.id}>
              <h3 className="font-medium">{index + 1}. {prompt?.title ?? step.promptId}</h3>
              {prompt ? (
                <>
                  <p className="mt-1 text-sm text-muted-foreground">{prompt.description}</p>
                  <WorkflowStepInputs
                    key={preparation.generation}
                    prompt={prompt}
                    stepNumber={index + 1}
                    values={preparation.stepValues(step.id)}
                    preview={byStep.get(step.id)?.content ?? prompt.content}
                    messages={preparation.compilation.issues.filter((issue) => issue.stepId === step.id).map((issue) => issue.message)}
                    onVariableChange={(name, value) => preparation.setVariable(step.id, name, value)}
                    onContextChange={(value) => preparation.setContext(step.id, value)}
                    onReadStateChange={preparation.onReadStateChange}
                  />
                </>
              ) : <p className="mt-2 text-sm text-amber-700 dark:text-amber-400">This prompt is unavailable in this selection.</p>}
            </li>
          );
        })}
      </ol>
      {selectionError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{selectionError}</p>}
      {preparation.sizeError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{preparation.sizeError}</p>}
      {unavailable.length > 0 ? (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          The complete selection is required before copying or downloading. Unavailable: {[...new Set(unavailable)].join(", ")}.
        </p>
      ) : !preparation.compilation.ok && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">Complete the highlighted inputs before copying or downloading prepared content.</p>
      )}
      {preparation.readingFiles && <p role="status" className="text-sm text-muted-foreground">Reading files… Prepared copy and downloads will be available when reading finishes.</p>}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void handleCopy()} disabled={busy || !canExport}>
          <Copy className="mr-2 h-4 w-4" />
          {copyLabel ?? `Copy prepared ${single ? "prompt" : bundle ? "bundle" : "collection"}`}
        </Button>
        <Button variant="outline" onClick={() => void handleDownload("md")} disabled={busy || !canExport}>
          <Download className="mr-2 h-4 w-4" />
          Download prepared Markdown
        </Button>
        {single || bundle ? (
          <Button variant="outline" onClick={() => void handleDownload("skill")} disabled={busy || !canExport}>
            <Download className="mr-2 h-4 w-4" />
            Download prepared SKILL.md
          </Button>
        ) : (
          <>
            <Button variant="outline" onClick={() => void handleDownload("md-files")} disabled={busy || !canExport}>
              <Package className="mr-2 h-4 w-4" />
              Download prepared Markdown files
            </Button>
            <Button variant="outline" onClick={() => void handleDownload("skill-files")} disabled={busy || !canExport}>
              <Package className="mr-2 h-4 w-4" />
              Download prepared skills ZIP
            </Button>
          </>
        )}
      </div>
      {Object.keys(preparation.inputs.steps ?? {}).length > 0 && (
        <Button type="button" variant="ghost" size="sm" onClick={preparation.reset} disabled={busy}>Reset filled values</Button>
      )}
    </div>
  );
  return renderContainer ? renderContainer(content) : content;
}

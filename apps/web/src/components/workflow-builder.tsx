"use client";

import { useState, useCallback, useMemo, useRef, useEffect, type ChangeEvent, type ReactNode } from "react";
import { motion, AnimatePresence, Reorder } from "framer-motion";
import {
  Plus,
  Trash2,
  GripVertical,
  ArrowRight,
  Copy,
  Download,
  Upload,
  Search,
  X,
  ChevronDown,
  Share2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { copyTextPromiseToClipboard } from "@/lib/clipboard";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { useRegistry } from "@/contexts/registry-context";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { compileExport } from "@/lib/export-request";
import { downloadWorkflow, readWorkflowDefinition, type WorkflowExportFormat } from "@/lib/workflow-export";
import { WorkflowStepInputs, useWorkflowPreparation } from "@/components/workflow-step-inputs";
import { ShareDialog, type ShareLink } from "@/components/sharing/ShareDialog";
import { shareWorkflowSchema } from "@/lib/share-links/share-content";

interface WorkflowBuilderProps {
  className?: string;
  onExport?: (workflow: Workflow) => void;
  initialWorkflow?: Workflow;
  draftStorageKey?: string;
  additionalPrompts?: ReadonlyMap<string, Prompt>;
}

interface DraftStep {
  id: string;
  promptId: string;
  note: string;
}

interface DraftWorkflow {
  id?: string;
  title: string;
  description: string;
  steps: DraftStep[];
  whenToUse?: string[];
}

const STORAGE_KEY = "jfp-workflow-draft";

const emptyDraft: DraftWorkflow = {
  title: "",
  description: "",
  steps: [],
};

/**
 * WorkflowBuilder - Create multi-step prompt workflows.
 *
 * Features:
 * - Search and add prompts as steps
 * - Drag to reorder steps
 * - Add handoff notes between steps
 * - Copy or download markdown and SKILL.md exports
 * - Start from a curated workflow template
 * - Auto-saves to localStorage
 */
export function WorkflowBuilder({ className, onExport, initialWorkflow, draftStorageKey = STORAGE_KEY, additionalPrompts }: WorkflowBuilderProps) {
  const { promptsMap: registryPromptsMap, workflows } = useRegistry();
  const promptsMap = useMemo(() => {
    if (!additionalPrompts?.size) return registryPromptsMap;
    // Shared snapshots are authorized by their caller and take precedence in
    // this editor only. Never write them into the registry or saved draft.
    return new Map([...registryPromptsMap, ...additionalPrompts]);
  }, [registryPromptsMap, additionalPrompts]);
  const prompts = useMemo(() => Array.from(promptsMap.values()), [promptsMap]);
  const [draft, setDraft, clearDraft] = useLocalStorage<DraftWorkflow>(
    draftStorageKey,
    initialWorkflow ? {
      ...initialWorkflow,
      steps: initialWorkflow.steps.map((step) => ({ ...step })),
      whenToUse: [...initialWorkflow.whenToUse],
    } : emptyDraft,
    { debounceMs: 500 }
  );

  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [workflowShare, setWorkflowShare] = useState<{ definition: string; link: ShareLink } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const hasDraft = !!(draft.steps.length || draft.title.trim() || draft.description.trim());
  const hasDraftRef = useRef(hasDraft);
  useEffect(() => { hasDraftRef.current = hasDraft; }, [hasDraft]);
  const { success, error } = useToast();

  // Filter prompts by search query
  const searchResults = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const query = searchQuery.toLowerCase();
    return prompts
      .filter(
        (p) =>
          p.title.toLowerCase().includes(query) ||
          p.description.toLowerCase().includes(query) ||
          p.id.toLowerCase().includes(query)
      )
      .slice(0, 8);
  }, [searchQuery, prompts]);

  // Add a step
  const addStep = useCallback(
    (prompt: Prompt) => {
      const newStep: DraftStep = {
        id: `step-${crypto.randomUUID()}`,
        promptId: prompt.id,
        note: "",
      };
      setDraft((prev) => ({
        ...prev,
        steps: [...prev.steps, newStep],
      }));
      setShowSearch(false);
      setSearchQuery("");
    },
    [setDraft]
  );

  // Remove a step
  const removeStep = useCallback(
    (stepId: string) => {
      setDraft((prev) => ({
        ...prev,
        steps: prev.steps.filter((s) => s.id !== stepId),
      }));
    },
    [setDraft]
  );

  // Update step note
  const updateStepNote = useCallback(
    (stepId: string, note: string) => {
      setDraft((prev) => ({
        ...prev,
        steps: prev.steps.map((s) => (s.id === stepId ? { ...s, note } : s)),
      }));
    },
    [setDraft]
  );

  // Reorder steps
  const reorderSteps = useCallback(
    (newOrder: DraftStep[]) => {
      setDraft((prev) => ({
        ...prev,
        steps: newOrder,
      }));
    },
    [setDraft]
  );

  const workflow = useMemo<Workflow>(() => ({
    id: draft.title.trim().toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 100)
      .replace(/-+$/, "") || "custom-workflow",
    title: draft.title.trim() || "Untitled Workflow",
    description: draft.description.trim() || "Custom workflow",
    steps: draft.steps.map((step) => ({ ...step })),
    whenToUse: draft.whenToUse ?? [],
  }), [draft]);

  const preparation = useWorkflowPreparation(workflow, promptsMap);
  const hasUnavailableSteps = draft.steps.some((step) => !promptsMap.has(step.promptId));
  const shareDefinition = useMemo(() => ({
    ...workflow, id: draft.id || workflow.id, description: draft.description,
  }), [workflow, draft.id, draft.description]);
  const shareValidation = useMemo(() => shareWorkflowSchema.safeParse(shareDefinition), [shareDefinition]);
  const definition = JSON.stringify(shareDefinition);
  const currentDefinition = useRef(definition);
  const existingShare = workflowShare?.definition === definition ? workflowShare.link : null;
  useEffect(() => { currentDefinition.current = definition; }, [definition]);

  const replaceDraft = useCallback((replacement: Workflow, message: string) => {
    if (hasDraftRef.current && !window.confirm(message)) return false;
    preparation.reset();
    setDraft({
      ...replacement,
      steps: replacement.steps.map((step) => ({ ...step })),
      whenToUse: [...replacement.whenToUse],
    });
    setShowSearch(false);
    setSearchQuery("");
    return true;
  }, [setDraft, preparation.reset]);

  const handleUseTemplate = useCallback((id: string) => {
    const template = workflows.find((item) => item.id === id);
    if (template) replaceDraft(template, "Replace your current draft with this workflow template?");
  }, [replaceDraft, workflows]);

  const handleImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || importing) return;
    setImporting(true);
    try {
      const imported = await readWorkflowDefinition(file);
      if (replaceDraft(imported, "Replace your current draft with the imported workflow?")) {
        success("Workflow imported", imported.title);
      }
    } catch (cause) {
      error("Import failed", cause instanceof Error ? cause.message : "Unable to read this file.");
    } finally {
      setImporting(false);
    }
  };

  const handleDownload = useCallback(async (format: WorkflowExportFormat) => {
    if (workflow.steps.length === 0 || exporting || (format !== "json" && !preparation.canExport)) return;
    setExporting(true);
    try {
      const document = format === "json" ? { ...workflow, id: draft.id || workflow.id, description: draft.description } : workflow;
      if (format === "json") await downloadWorkflow(document, format, promptsMap);
      else await downloadWorkflow(document, format, promptsMap, preparation.inputs);
      onExport?.(document);
      const messages = { skill: "SKILL.md is ready to install", md: "Markdown is ready to use", json: "Editable JSON is ready" };
      success("Workflow downloaded", messages[format]);
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again");
    } finally {
      setExporting(false);
    }
  }, [workflow, draft.id, draft.description, promptsMap, exporting, preparation.canExport, preparation.inputs, onExport, success, error]);

  // Export workflow
  const handleExport = useCallback(async () => {
    if (workflow.steps.length === 0 || exporting || !preparation.canExport) return;
    setExporting(true);
    try {
      const result = await copyTextPromiseToClipboard(
        compileExport({ workflow, format: "md", inputs: preparation.inputs }, promptsMap).then((document) => document.content)
      );
      if (result.success) {
        onExport?.(workflow);
        success("Copied workflow", `${workflow.steps.length} steps copied to clipboard`);
      } else {
        error("Failed to copy", "Please try copying manually");
      }
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again");
    } finally {
      setExporting(false);
    }
  }, [workflow, promptsMap, exporting, preparation.canExport, preparation.inputs, onExport, success, error]);

  // Clear and start fresh
  const handleClear = useCallback(() => {
    preparation.reset();
    // A seeded draft must stay empty after clearing, including on the next visit.
    if (initialWorkflow) setDraft(emptyDraft);
    else clearDraft();
  }, [clearDraft, setDraft, initialWorkflow, preparation.reset]);

  return (
    <div className={cn("space-y-6", className)}>
      {/* Header */}
      <div className="space-y-4">
        <input type="file" accept=".json,application/json" hidden ref={fileInput}
          aria-label="Choose workflow JSON file" onChange={handleImport} />
        <Button type="button" variant="outline" disabled={importing} onClick={() => fileInput.current?.click()}>
          <Upload className="w-4 h-4 mr-2" />
          {importing ? "Importing…" : "Import workflow JSON"}
        </Button>
        {workflows.length > 0 && (
          <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300">
            Start from a template
            <select
              value=""
              onChange={(event) => handleUseTemplate(event.target.value)}
              className="mt-2 w-full rounded-lg border border-neutral-200 bg-white p-2 dark:border-neutral-700 dark:bg-neutral-900"
            >
              <option value="" disabled>Choose a curated workflow...</option>
              {workflows.map((template) => (
                <option key={template.id} value={template.id}>{template.title}</option>
              ))}
            </select>
          </label>
        )}
        <input
          type="text"
          value={draft.title}
          onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
          placeholder="Workflow title..."
          maxLength={200}
          aria-label="Workflow title"
          className={cn(
            "w-full text-2xl font-bold bg-transparent",
            "border-b border-transparent focus:border-neutral-300 dark:focus:border-neutral-600",
            "outline-none transition-colors pb-1",
            "placeholder:text-neutral-400"
          )}
        />
        <textarea
          value={draft.description}
          onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
          placeholder="Describe what this workflow accomplishes..."
          maxLength={2000}
          aria-label="Workflow description"
          rows={2}
          className={cn(
            "w-full text-sm bg-transparent resize-none",
            "border-b border-transparent focus:border-neutral-300 dark:focus:border-neutral-600",
            "outline-none transition-colors pb-1",
            "placeholder:text-neutral-400"
          )}
        />
      </div>

      {/* Steps */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
            Steps ({draft.steps.length})
          </h3>
          {draft.steps.length > 0 && (
            <button
              onClick={handleClear}
              className="text-xs text-neutral-400 hover:text-red-500 transition-colors"
            >
              Clear all
            </button>
          )}
        </div>

        {draft.steps.length === 0 ? (
          <div className="text-center py-8 text-neutral-400">
            <p>No steps yet. Add prompts to build your workflow.</p>
          </div>
        ) : (
          <Reorder.Group
            values={draft.steps}
            onReorder={reorderSteps}
            className="space-y-3"
          >
            {draft.steps.map((step, index) => (
              <StepCard
                key={step.id}
                step={step}
                prompt={promptsMap.get(step.promptId)}
                index={index}
                isLast={index === draft.steps.length - 1}
                onRemove={() => removeStep(step.id)}
                onUpdateNote={(note) => updateStepNote(step.id, note)}
              >
                {promptsMap.has(step.promptId) && (
                  <WorkflowStepInputs
                    key={preparation.generation}
                    prompt={promptsMap.get(step.promptId)!}
                    stepNumber={index + 1}
                    values={preparation.stepValues(step.id)}
                    preview={preparation.compilation.steps.find((compiled) => compiled.id === step.id)?.prompt.content ?? promptsMap.get(step.promptId)!.content}
                    messages={preparation.compilation.issues.filter((issue) => issue.stepId === step.id).map((issue) => issue.message)}
                    onVariableChange={(name, value) => preparation.setVariable(step.id, name, value)}
                    onContextChange={(value) => preparation.setContext(step.id, value)}
                    onReadStateChange={preparation.onReadStateChange}
                  />
                )}
              </StepCard>
            ))}
          </Reorder.Group>
        )}
      </div>

      {/* Add Step Button / Search */}
      <AnimatePresence mode="wait">
        {showSearch ? (
          <motion.div
            key="search"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="relative">
              <Search className="absolute left-3 top-3 w-4 h-4 text-neutral-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search prompts..."
                autoFocus
                className={cn(
                  "w-full pl-10 pr-10 py-3 rounded-xl",
                  "border border-neutral-200 dark:border-neutral-700",
                  "bg-white dark:bg-neutral-800",
                  "focus:outline-none focus:ring-2 focus:ring-violet-500"
                )}
              />
              <button
                onClick={() => {
                  setShowSearch(false);
                  setSearchQuery("");
                }}
                className="absolute right-3 top-3 text-neutral-400 hover:text-neutral-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {searchResults.length > 0 && (
              <div className="mt-2 border rounded-xl overflow-hidden divide-y dark:divide-neutral-700">
                {searchResults.map((prompt) => (
                  <button
                    key={prompt.id}
                    onClick={() => addStep(prompt)}
                    className={cn(
                      "w-full text-left p-3",
                      "hover:bg-neutral-50 dark:hover:bg-neutral-800/50",
                      "transition-colors"
                    )}
                  >
                    <div className="font-medium text-sm">{prompt.title}</div>
                    <div className="text-xs text-neutral-500 line-clamp-1">
                      {prompt.description}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="add-button"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
          >
            <Button
              variant="outline"
              onClick={() => setShowSearch(true)}
              disabled={draft.steps.length >= 200}
              className="w-full"
            >
              <Plus className="w-4 h-4 mr-2" />
              Add Step
            </Button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Export Actions */}
      {preparation.sizeError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{preparation.sizeError}</p>}
      {workflow.steps.length > 0 && !hasUnavailableSteps && !preparation.compilation.ok && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">Complete the highlighted step inputs before copying or downloading the prepared workflow.</p>
      )}
      {preparation.readingFiles && <p role="status" className="text-sm text-muted-foreground">Reading step files… Copy and document downloads will be available when reading finishes.</p>}
      {hasUnavailableSteps && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          Some steps are unavailable in this catalog. Your draft and notes are saved.
          Download editable JSON to keep them, or remove them to export Markdown and SKILL.md.
        </p>
      )}
      {draft.steps.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setSharing(true)} disabled={hasUnavailableSteps || !shareValidation.success}>
            <Share2 className="w-4 h-4 mr-2" />
            Share Workflow
          </Button>
          <Button variant="outline" onClick={() => handleDownload("json")} disabled={exporting}>
            <Download className="w-4 h-4 mr-2" />
            Download editable JSON
          </Button>
          <Button onClick={handleExport} disabled={exporting || !preparation.canExport}>
            <Copy className="w-4 h-4 mr-2" />
            Copy as Markdown
          </Button>
          <Button variant="outline" onClick={() => handleDownload("md")} disabled={exporting || !preparation.canExport}>
            <Download className="w-4 h-4 mr-2" />
            Download Markdown
          </Button>
          <Button variant="outline" onClick={() => handleDownload("skill")} disabled={exporting || !preparation.canExport}>
            <Download className="w-4 h-4 mr-2" />
            Download SKILL.md
          </Button>
        </div>
      )}
      {draft.steps.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Filled values are used for copy and document downloads in this session. Editable JSON and share links save the reusable steps and notes.
        </p>
      )}
      {draft.steps.length > 0 && !shareValidation.success && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          Before sharing: {shareValidation.error.issues[0]?.message}
        </p>
      )}
      <ShareDialog
        key={definition}
        open={sharing}
        onOpenChange={setSharing}
        contentType="workflow"
        contentId={shareDefinition.id}
        contentTitle={shareDefinition.title}
        workflow={shareDefinition}
        existingShare={existingShare}
        onShareCreated={(link) => {
          if (currentDefinition.current === definition) setWorkflowShare({ definition, link });
        }}
        onShareRevoked={() => setWorkflowShare((current) =>
          current?.definition === definition && current.link.linkCode === existingShare?.linkCode ? null : current
        )}
      />
      {Object.keys(preparation.inputs.steps ?? {}).length > 0 && (
        <Button type="button" variant="ghost" size="sm" onClick={preparation.reset} disabled={exporting}>Reset filled values</Button>
      )}
    </div>
  );
}

interface StepCardProps {
  step: DraftStep;
  prompt: Prompt | undefined;
  index: number;
  isLast: boolean;
  onRemove: () => void;
  onUpdateNote: (note: string) => void;
  children?: ReactNode;
}

function StepCard({ step, prompt, index, isLast, onRemove, onUpdateNote, children }: StepCardProps) {
  const [noteExpanded, setNoteExpanded] = useState(false);

  return (
    <Reorder.Item
      value={step}
      className="relative"
    >
      <motion.div
        layout
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -20 }}
        className={cn(
          "p-4 rounded-xl border",
          "bg-white dark:bg-neutral-900",
          "border-neutral-200 dark:border-neutral-700",
          "shadow-sm"
        )}
      >
        <div className="flex items-start gap-3">
          {/* Drag handle */}
          <div className="cursor-grab active:cursor-grabbing text-neutral-400 hover:text-neutral-600">
            <GripVertical className="w-5 h-5" />
          </div>

          {/* Step number */}
          <div className="w-8 h-8 rounded-full bg-violet-500 text-white flex items-center justify-center text-sm font-bold flex-shrink-0">
            {index + 1}
          </div>

          {/* Content */}
          <div className="flex-1 min-w-0">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="font-medium text-neutral-900 dark:text-neutral-100">
                  {prompt?.title ?? step.promptId}
                </h4>
                <Badge variant="secondary" className="mt-1">
                  {prompt?.category ?? "Unavailable in this catalog"}
                </Badge>
              </div>
              <button
                onClick={onRemove}
                aria-label={`Remove step ${index + 1}: ${prompt?.title ?? step.promptId}`}
                className="text-neutral-400 hover:text-red-500 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>

            {/* Handoff note */}
            <button
              onClick={() => setNoteExpanded(!noteExpanded)}
              className="mt-3 flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-700"
            >
              <ChevronDown
                className={cn(
                  "w-3 h-3 transition-transform",
                  noteExpanded && "rotate-180"
                )}
              />
              Handoff note
            </button>

            <AnimatePresence>
              {noteExpanded && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  className="overflow-hidden"
                >
                  <textarea
                    value={step.note}
                    onChange={(e) => onUpdateNote(e.target.value)}
                    placeholder="Instructions for transitioning to the next step..."
                    maxLength={4000}
                    aria-label={`Handoff note for step ${index + 1}`}
                    rows={2}
                    className={cn(
                      "w-full mt-2 p-2 text-sm rounded-lg resize-none",
                      "border border-neutral-200 dark:border-neutral-700",
                      "bg-neutral-50 dark:bg-neutral-800",
                      "focus:outline-none focus:ring-2 focus:ring-violet-500"
                    )}
                  />
                </motion.div>
              )}
            </AnimatePresence>
            {children}
          </div>
        </div>
      </motion.div>

      {/* Arrow to next step */}
      {!isLast && (
        <div className="flex justify-center py-2">
          <ArrowRight className="w-4 h-4 text-neutral-300 dark:text-neutral-600 rotate-90" />
        </div>
      )}
    </Reorder.Item>
  );
}

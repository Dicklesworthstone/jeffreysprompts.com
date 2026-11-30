"use client";

import { useState, useCallback, useMemo } from "react";
import { motion, AnimatePresence, Reorder } from "framer-motion";
import {
  Plus,
  Trash2,
  GripVertical,
  ArrowRight,
  Copy,
  Download,
  Search,
  X,
  ChevronDown,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { copyTextPromiseToClipboard } from "@/lib/clipboard";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { useRegistry } from "@/contexts/registry-context";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { workflows, type Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { compileExport } from "@/lib/export-request";
import { downloadWorkflow, type WorkflowExportFormat } from "@/lib/workflow-export";

interface WorkflowBuilderProps {
  className?: string;
  onExport?: (workflow: Workflow) => void;
}

interface DraftStep {
  id: string;
  promptId: string;
  note: string;
}

interface DraftWorkflow {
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
export function WorkflowBuilder({ className, onExport }: WorkflowBuilderProps) {
  const { prompts, promptsMap } = useRegistry();
  const [draft, setDraft, clearDraft] = useLocalStorage<DraftWorkflow>(
    STORAGE_KEY,
    emptyDraft,
    { debounceMs: 500 }
  );

  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [exporting, setExporting] = useState(false);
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

  const hasUnavailableSteps = draft.steps.some((step) => !promptsMap.has(step.promptId));

  const handleUseTemplate = useCallback((id: string) => {
    const template = workflows.find((item) => item.id === id);
    if (!template) return;
    const hasDraft = draft.steps.length > 0 || draft.title.trim().length > 0 || draft.description.trim().length > 0;
    if (hasDraft && !window.confirm("Replace your current draft with this workflow template?")) {
      return;
    }
    setDraft({
      title: template.title,
      description: template.description,
      steps: template.steps.map((step) => ({ ...step })),
      whenToUse: [...template.whenToUse],
    });
    setShowSearch(false);
    setSearchQuery("");
  }, [draft, setDraft]);

  const handleDownload = useCallback(async (format: WorkflowExportFormat) => {
    if (workflow.steps.length === 0 || exporting) return;
    setExporting(true);
    try {
      await downloadWorkflow(workflow, format, promptsMap);
      onExport?.(workflow);
      success("Workflow downloaded", format === "skill" ? "SKILL.md is ready to install" : "Markdown is ready to use");
    } catch (cause) {
      error("Export failed", cause instanceof Error ? cause.message : "Please try again");
    } finally {
      setExporting(false);
    }
  }, [workflow, promptsMap, exporting, onExport, success, error]);

  // Export workflow
  const handleExport = useCallback(async () => {
    if (workflow.steps.length === 0 || exporting) return;
    setExporting(true);
    try {
      const result = await copyTextPromiseToClipboard(
        compileExport({ workflow, format: "md" }, promptsMap).then((document) => document.content)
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
  }, [workflow, promptsMap, exporting, onExport, success, error]);

  // Clear and start fresh
  const handleClear = useCallback(() => {
    clearDraft();
  }, [clearDraft]);

  return (
    <div className={cn("space-y-6", className)}>
      {/* Header */}
      <div className="space-y-4">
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
              />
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
      {hasUnavailableSteps && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          Some steps are unavailable in this catalog. Your draft and notes are saved.
          Remove those steps or wait for the catalog to refresh before exporting.
        </p>
      )}
      {draft.steps.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={handleExport} disabled={exporting || hasUnavailableSteps}>
            <Copy className="w-4 h-4 mr-2" />
            Copy as Markdown
          </Button>
          <Button variant="outline" onClick={() => handleDownload("md")} disabled={exporting || hasUnavailableSteps}>
            <Download className="w-4 h-4 mr-2" />
            Download Markdown
          </Button>
          <Button variant="outline" onClick={() => handleDownload("skill")} disabled={exporting || hasUnavailableSteps}>
            <Download className="w-4 h-4 mr-2" />
            Download SKILL.md
          </Button>
        </div>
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
}

function StepCard({ step, prompt, index, isLast, onRemove, onUpdateNote }: StepCardProps) {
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

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import Link from "next/link";
import { useLocale } from "next-intl";
import { localizeHref } from "@/i18n/config";
import { WorkflowDetails } from "@/components/workflow-details";
import { Sparkles, ArrowRight } from "lucide-react";
import { WorkflowBuilder, type WorkflowBuilderHandle } from "@/components/workflow-builder";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { trackHistoryView } from "@/lib/history/client";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { useRegistry } from "@/contexts/registry-context";
import { downloadWorkflow } from "@/lib/workflow-export";
import { getSavedWorkflow, removeSavedWorkflow, saveWorkflow, useWorkflowLibrary, type SavedWorkflow } from "@/lib/workflow-library";
import { finishWorkflowHandoff, readWorkflowHandoff, SAVED_WORKFLOW_LINK_EVENT, WORKFLOW_HANDOFF_EVENT } from "@/lib/workflow-handoff";

export default function WorkflowsPage() {
  const { workflows } = useRegistry();
  const [activeTab, setActiveTab] = useState<"builder" | "saved" | "library">("builder");
  const library = useWorkflowLibrary();
  const builder = useRef<WorkflowBuilderHandle>(null);
  const { success, error } = useToast();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const handledRequest = useRef<string | null>(null);

  const receiveHandoff = useCallback((event?: Event) => {
    try {
      const hash = window.location.hash;
      const fromLink = event?.type !== WORKFLOW_HANDOFF_EVENT && hash.startsWith("#saved=");
      if (event?.type === SAVED_WORKFLOW_LINK_EVENT) handledRequest.current = null;
      // Saved definitions stay in this browser; links carry only the entry ID.
      const request = fromLink ? {
        requestId: `link:${hash}`,
        savedWorkflowId: decodeURIComponent(hash.slice("#saved=".length)),
      } : readWorkflowHandoff();
      if (!request) { handledRequest.current = null; setHandoffError(null); return; }
      if (request.requestId === handledRequest.current || !builder.current) return;
      handledRequest.current = request.requestId;
      setHandoffError(null);
      // The editor reads the saved entry and confirms replacement of its draft.
      // Cancelling keeps both the current editor and the incoming saved workflow.
      if (builder.current.openSavedWorkflow(request.savedWorkflowId)) setActiveTab("builder");
      if (!fromLink) finishWorkflowHandoff(request.requestId);
    } catch (cause) {
      // An invalid hash is still a navigation. Returning to the previous valid
      // link must retry it instead of retaining the invalid-link error.
      if (cause instanceof URIError) handledRequest.current = null;
      setHandoffError(cause instanceof URIError
        ? "This saved workflow link is invalid. Choose a workflow from My workflows."
        : cause instanceof Error ? cause.message : "Could not open the saved workflow. Find it in My workflows or try again.");
    }
  }, []);

  useEffect(() => {
    // Let the editor and browser library hydrate before considering replacement.
    if (!library.ready) return;
    window.addEventListener(WORKFLOW_HANDOFF_EVENT, receiveHandoff);
    window.addEventListener(SAVED_WORKFLOW_LINK_EVENT, receiveHandoff);
    window.addEventListener("hashchange", receiveHandoff);
    window.addEventListener("popstate", receiveHandoff);
    receiveHandoff();
    return () => {
      window.removeEventListener(WORKFLOW_HANDOFF_EVENT, receiveHandoff);
      window.removeEventListener(SAVED_WORKFLOW_LINK_EVENT, receiveHandoff);
      window.removeEventListener("hashchange", receiveHandoff);
      window.removeEventListener("popstate", receiveHandoff);
    };
  }, [library.ready, receiveHandoff]);

  function reportFailure(cause: unknown) {
    const message = cause instanceof Error ? cause.message : "This workflow action could not be completed. Please try again.";
    setLibraryError(message);
    error("Workflow action failed", message);
  }

  function openSaved(entry: SavedWorkflow) {
    try {
      if (builder.current?.openSavedWorkflow(entry.id)) {
        setLibraryError(null);
        setActiveTab("builder");
      }
    } catch (cause) { reportFailure(cause); }
  }

  async function actOnSaved(entry: SavedWorkflow, action: "duplicate" | "remove" | "download") {
    if (pendingId) return;
    if (action === "remove" && !window.confirm(`Remove “${entry.workflow.title}” from My workflows? Your current editor and downloaded copies will be kept.`)) return;
    setPendingId(entry.id);
    setLibraryError(null);
    try {
      if (action === "remove") {
        await removeSavedWorkflow({ id: entry.id, revision: entry.revision });
        success("Workflow removed", entry.workflow.title);
      } else {
        const current = getSavedWorkflow(entry.id);
        if (action === "duplicate") {
          const copy = await saveWorkflow({ ...current.workflow, title: `Copy of ${current.workflow.title.slice(0, 192)}` });
          success("Workflow duplicated", copy.workflow.title);
        } else {
          await downloadWorkflow(current.workflow, "json");
          success("Workflow downloaded", "Editable JSON is ready to keep or import on another device.");
        }
      }
    } catch (cause) { reportFailure(cause); }
    finally { setPendingId(null); }
  }

  return (
    <main className="min-h-screen py-16 px-4">
      <div className="max-w-4xl mx-auto">
        {/* Header */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="text-center mb-12"
        >
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-violet-500/10 text-violet-600 dark:text-violet-400 text-sm mb-4">
            <Sparkles className="w-4 h-4" />
            Multi-Step Workflows
          </div>
          <h1 className="text-4xl font-bold mb-4">Workflow Builder</h1>
          <p className="text-neutral-600 dark:text-neutral-400 max-w-2xl mx-auto">
            Chain prompts together into powerful workflows. Add steps, customize handoff notes,
            and download markdown or SKILL.md for use with your AI assistant.
          </p>
        </motion.div>

        {/* Tab Switcher */}
        <div className="flex justify-center mb-8">
          <div className="inline-flex flex-wrap rounded-lg border border-neutral-200 dark:border-neutral-700 p-1">
            <button
              onClick={() => setActiveTab("builder")}
              aria-pressed={activeTab === "builder"}
              className={cn(
                "px-4 py-2 rounded-md text-sm font-medium transition-colors",
                activeTab === "builder"
                  ? "bg-violet-500 text-white"
                  : "text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100"
              )}
            >
              Builder
            </button>
            <button
              onClick={() => setActiveTab("saved")}
              aria-pressed={activeTab === "saved"}
              className={cn(
                "px-4 py-2 rounded-md text-sm font-medium transition-colors",
                activeTab === "saved"
                  ? "bg-violet-500 text-white"
                  : "text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100"
              )}
            >
              My workflows ({library.entries.length})
            </button>
            <button
              onClick={() => setActiveTab("library")}
              aria-pressed={activeTab === "library"}
              className={cn(
                "px-4 py-2 rounded-md text-sm font-medium transition-colors",
                activeTab === "library"
                  ? "bg-violet-500 text-white"
                  : "text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100"
              )}
            >
              Curated ({workflows.length})
            </button>
          </div>
        </div>

        {handoffError && (
          <div role="alert" className="mb-6 space-y-3 rounded-lg border border-amber-300 p-4">
            <p className="text-sm">{handoffError}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => { handledRequest.current = null; receiveHandoff(); }}>
                Retry opening workflow
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setActiveTab("saved")}>View My workflows</Button>
            </div>
          </div>
        )}

        {/* Content */}
        {/* Keep the editor mounted while browsing the library so session inputs
            and unfinished edits survive tab changes. */}
          <motion.div
            hidden={activeTab !== "builder"}
            role="region"
            aria-label="Workflow editor"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1 }}
          >
            <Card className="p-6">
              <WorkflowBuilder ref={builder} />
            </Card>
          </motion.div>
        {activeTab === "saved" && (
          <div className="space-y-4" role="region" aria-label="Saved workflows">
            <p className="text-sm text-muted-foreground">
              Keep reusable workflows in this browser. Filled inputs stay in the editing session.
              Download editable JSON to back up a workflow or move it to another device.
            </p>
            {(libraryError || library.storageError) && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">{libraryError || library.storageError}</p>
            )}
            {library.unreadableCount > 0 && (
              <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
                {library.unreadableCount} saved {library.unreadableCount === 1 ? "workflow could" : "workflows could"} not be read. Their stored data has been left unchanged.
              </p>
            )}
            {!library.ready ? (
              <p role="status" className="py-8 text-center text-muted-foreground">Loading saved workflows…</p>
            ) : library.entries.length === 0 && !library.storageError && library.unreadableCount === 0 ? (
              <Card className="p-8 text-center">
                <h2 className="font-semibold">No saved workflows yet</h2>
                <p className="mt-2 text-sm text-muted-foreground">Build or import a workflow, then choose Save to My workflows.</p>
                <Button className="mt-4" variant="outline" onClick={() => setActiveTab("builder")}>Open builder</Button>
              </Card>
            ) : library.entries.map((entry) => (
              <Card key={entry.id} className="p-6 space-y-4" role="article" aria-label={entry.workflow.title}>
                <div>
                  <h2 className="font-semibold text-lg">{entry.workflow.title}</h2>
                  {entry.workflow.description && <p className="mt-1 text-sm text-muted-foreground">{entry.workflow.description}</p>}
                  <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    <Badge variant="secondary">{entry.workflow.steps.length} steps</Badge>
                    <span>Saved {new Date(entry.updatedAt).toLocaleString()}</span>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => openSaved(entry)} disabled={!!pendingId}>Open workflow</Button>
                  <Button size="sm" variant="outline" onClick={() => actOnSaved(entry, "duplicate")} disabled={!!pendingId}>Duplicate</Button>
                  <Button size="sm" variant="outline" onClick={() => actOnSaved(entry, "download")} disabled={!!pendingId}>Download editable JSON</Button>
                  <Button size="sm" variant="ghost" onClick={() => actOnSaved(entry, "remove")} disabled={!!pendingId}>Remove</Button>
                </div>
              </Card>
            ))}
          </div>
        )}
        {activeTab === "library" && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1 }}
            className="space-y-4"
          >
            {workflows.length === 0 ? (
              <div className="text-center py-12 text-neutral-500">
                No curated workflows yet. Check back soon!
              </div>
            ) : (
              workflows.map((workflow) => (
                <WorkflowCard key={workflow.id} workflow={workflow} />
              ))
            )}
          </motion.div>
        )}
      </div>
    </main>
  );
}

interface WorkflowCardProps {
  workflow: Workflow;
}

function WorkflowCard({ workflow }: WorkflowCardProps) {
  const [expanded, setExpanded] = useState(false);
  const locale = useLocale();

  useEffect(() => {
    if (!expanded) return;
    trackHistoryView({ resourceType: "workflow", resourceId: workflow.id, source: "workflow_expand" });
  }, [expanded, workflow.id]);

  return (
    <Card className="overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full text-left p-6"
      >
        <div className="flex items-start justify-between">
          <div className="flex-1">
            <h3 className="font-semibold text-lg">{workflow.title}</h3>
            <p className="text-sm text-neutral-600 dark:text-neutral-400 mt-1">
              {workflow.description}
            </p>
            <div className="flex items-center gap-2 mt-3">
              <Badge variant="secondary">{workflow.steps.length} steps</Badge>
              {workflow.whenToUse.length > 0 && (
                <span className="text-xs text-neutral-500">
                  {workflow.whenToUse[0]}
                </span>
              )}
            </div>
          </div>
            <ArrowRight
              className={cn(
                "w-5 h-5 text-neutral-400 transition-transform",
                expanded && "rotate-90"
              )}
            />
        </div>
      </button>

      {expanded && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          className="border-t dark:border-neutral-700"
        >
          <div className="p-6 space-y-4">
            <WorkflowDetails workflow={workflow} />
            <Link className="inline-block text-sm underline" href={localizeHref(locale, `/workflows/${workflow.id}`)}>
              Open workflow page
            </Link>
          </div>
        </motion.div>
      )}
    </Card>
  );
}

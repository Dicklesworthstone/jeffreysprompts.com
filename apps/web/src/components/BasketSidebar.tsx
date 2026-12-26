"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import {
  X,
  Trash2,
  FileText,
  Package,
  Check,
  ShoppingBasket,
  Sparkles,
  Terminal,
  Share2,
  Workflow,
} from "lucide-react";
import { useBasket } from "@/hooks/use-basket";
import { Button } from "./ui/button";
import { useToast } from "./ui/toast";
import { cn } from "@/lib/utils";
import { localizeHref } from "@/i18n/config";
import { handoffWorkflow, workflowFromSelection } from "@/lib/workflow-handoff";
import { MAX_WORKFLOW_STEPS } from "@jeffreysprompts/core/prompts";
import { trackEvent } from "@/lib/analytics";
import { copyToClipboard } from "@/lib/clipboard";
import { useRegistry } from "@/contexts/registry-context";
import { generateInstallScript } from "@jeffreysprompts/core/export/skill-document";
import { exportPromptCollection, loadZip } from "@/lib/prompt-export";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { ShareDialog, type ShareLink } from "./sharing/ShareDialog";
import { siteHasStorage } from "@/lib/redis-command";
import { MAX_COLLECTION_PROMPTS } from "@/lib/share-links/share-content";
import { MAX_EXPORT_IDS } from "@/lib/export-request";
import { PromptCollectionPreparation } from "./PromptCollectionPreparation";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

interface BasketSidebarProps {
  isOpen: boolean;
  onClose: () => void;
}

// Helper functions
function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  // Defer cleanup so the browser can finish initiating the download
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 100);
}

export function BasketSidebar({ isOpen, onClose }: BasketSidebarProps) {
  const { items, removeItem, clearBasket } = useBasket();
  const { promptsMap } = useRegistry();
  const { toast } = useToast();
  const router = useRouter();
  const locale = useLocale();
  const [copied, setCopied] = useState(false);
  const [, setCopyFlash] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [isMounted, setIsMounted] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [preparationStarted, setPreparationStarted] = useState(false);
  const [creatingWorkflow, setCreatingWorkflow] = useState(false);
  const prepareButtonRef = useRef<HTMLButtonElement>(null);
  const [basketShare, setBasketShare] = useState<{ selection: string; link: ShareLink } | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefersReducedMotion = useReducedMotion();

  // Portal mounting (client-side only)
  useEffect(() => {
    setIsMounted(true);
  }, []);

  useEffect(() => {
    if (isOpen) loadZip().catch(() => {});
  }, [isOpen]);

  const basketPrompts = useMemo(
    () => items.map((id) => promptsMap.get(id)).filter((p): p is Prompt => p !== undefined),
    [items, promptsMap]
  );

  // A saved selection may be newer than the embedded/offline catalog. Keep its
  // IDs until the user removes them, so a background refresh can resolve them.
  const hasUnavailableItems = basketPrompts.length !== items.length;
  const selection = JSON.stringify(items);
  const currentSelection = useRef(selection);
  const collection = useMemo(() => ({ title: "My prompt collection", promptIds: items }), [items]);
  const existingShare = basketShare?.selection === selection ? basketShare.link : null;

  useEffect(() => { currentSelection.current = selection; }, [selection]);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      if (copyFlashTimerRef.current) clearTimeout(copyFlashTimerRef.current);
    };
  }, []);

  const handleDownloadMarkdown = async () => {
    if (basketPrompts.length === 0) return;

    setExporting(true);
    try {
      const ids = basketPrompts.map((p) => p.id);
      const { blob, filename } = await exportPromptCollection(ids, "md", promptsMap);
      downloadBlob(blob, filename);
      toast({
        type: "success",
        title: "Downloaded",
        message: `${basketPrompts.length} prompt${basketPrompts.length > 1 ? "s" : ""} exported as Markdown`,
      });
      trackEvent("export", { format: "md", count: basketPrompts.length, source: "basket" });
    } catch {
      toast({
        title: "Export failed",
        message: "Could not generate markdown files",
        type: "error",
      });
    } finally {
      setExporting(false);
    }
  };

  const handleDownloadSkills = async () => {
    if (basketPrompts.length === 0) return;

    setExporting(true);
    try {
      const ids = basketPrompts.map((p) => p.id);
      const { blob, filename } = await exportPromptCollection(ids, "skill", promptsMap);
      downloadBlob(blob, filename);
      toast({
        type: "success",
        title: "Downloaded",
        message: `${basketPrompts.length} skill${basketPrompts.length > 1 ? "s" : ""} ready to install`,
      });
      trackEvent("export", { format: "skill", count: basketPrompts.length, source: "basket" });
    } catch {
      toast({
        title: "Export failed",
        message: "Could not generate skill files",
        type: "error",
      });
    } finally {
      setExporting(false);
    }
  };

  const handleCopyInstallCommand = async () => {
    if (basketPrompts.length === 0) return;

    const command = generateInstallScript(basketPrompts);
    const result = await copyToClipboard(command);

    if (result.success) {
      setCopied(true);
      setCopyFlash(true);

      // Haptic feedback for mobile devices
      if ("vibrate" in navigator) {
        navigator.vibrate(50);
      }

      toast({
        type: "success",
        title: "Copied",
        message: "Install command copied to clipboard",
      });
      trackEvent("skill_install", { count: basketPrompts.length, source: "basket" });

      // Reset flash quickly
      if (copyFlashTimerRef.current) clearTimeout(copyFlashTimerRef.current);
      copyFlashTimerRef.current = setTimeout(() => setCopyFlash(false), 300);

      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = setTimeout(() => {
        setCopied(false);
        resetTimerRef.current = null;
      }, 2000);
    } else {
      console.error("Clipboard copy failed:", result.error);
      toast({
        title: "Copy failed",
        message: "Could not copy to clipboard",
        type: "error",
      });
    }
  };

  const handleCreateWorkflow = async () => {
    if (creatingWorkflow) return;
    setCreatingWorkflow(true);
    try {
      const workflow = workflowFromSelection({
        title: "My prompt workflow",
        description: "A workflow created from your selected prompts.",
        promptIds: items,
        promptsMap,
      });
      await handoffWorkflow(workflow, () => router.push(localizeHref(locale, "/workflows")));
      toast({ type: "success", title: "Workflow saved", message: "Your selection is ready to customize in Workflow Builder." });
      onClose();
    } catch (cause) {
      toast({
        type: "error",
        title: "Could not open workflow",
        message: cause instanceof Error ? cause.message : "Please try again. Your basket has been kept.",
      });
    } finally {
      setCreatingWorkflow(false);
    }
  };

  const handleClearBasket = () => {
    const count = items.length;
    clearBasket();
    toast({
      type: "info",
      title: "Basket cleared",
      message: "All items removed from basket",
    });
    trackEvent("basket_clear", { count, source: "sidebar" });
  };

  // Don't render on server (portal requires document.body)
  if (!isMounted) return null;

  return createPortal(
    <>
    <AnimatePresence>
      {isOpen && !sharing && !preparing && (
        <>
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
            className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[9998]"
            onClick={onClose}
            aria-hidden="true"
          />

          {/* Sidebar */}
          <motion.aside
            role="dialog"
            aria-modal="true"
            aria-label="Shopping basket"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 300, damping: 30 }}
            className={cn(
              "fixed right-0 top-0 h-full w-full sm:w-[380px] z-[9999] flex flex-col border-l border-neutral-200 dark:border-neutral-800 shadow-2xl",
              "bg-white/90 dark:bg-neutral-950/90 backdrop-blur-2xl"
            )}
          >
            {/* Header */}
            <div className="flex items-center justify-between p-6 border-b border-neutral-100 dark:border-neutral-800">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-indigo-500/10 text-indigo-500">
                  <ShoppingBasket className="h-5 w-5" aria-hidden="true" />
                </div>
                <div>
                  <h2 className="font-bold text-lg leading-tight">Your Basket</h2>
                  <p className="text-xs font-bold uppercase tracking-widest text-neutral-400">
                    {items.length} {items.length === 1 ? "Item" : "Items"}
                  </p>
                </div>
              </div>
              <Button 
                variant="ghost" 
                size="icon"
                onClick={onClose}
                aria-label="Close basket"
                className="h-10 w-10 rounded-full hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </Button>
            </div>

            {/* Items list */}
            <div className="flex-1 overflow-y-auto p-6 scrollbar-thin">
              <ul className="space-y-3">
                <AnimatePresence mode="popLayout">
                  {items.length === 0 ? (
                    <motion.li 
                      key="empty-state"
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.9 }}
                      className="flex flex-col items-center justify-center py-20 px-6 text-center list-none"
                    >
                      <div className="relative mb-8">
                        <motion.div 
                          animate={{ y: [0, -10, 0] }}
                          transition={{ duration: 4, repeat: Infinity, ease: "easeInOut" }}
                          className="w-24 h-24 rounded-3xl bg-neutral-100 dark:bg-neutral-800 flex items-center justify-center shadow-inner"
                        >
                          <ShoppingBasket className="h-12 w-12 text-neutral-300 dark:text-neutral-600" aria-hidden="true" />
                        </motion.div>
                        <Sparkles className="absolute -top-2 -right-2 h-8 w-8 text-amber-400/50 animate-pulse" aria-hidden="true" />
                      </div>

                      <h3 className="text-xl font-bold text-neutral-900 dark:text-white mb-3">
                        Empty Basket
                      </h3>

                      <p className="text-sm font-medium text-neutral-500 dark:text-neutral-400 mb-8 leading-relaxed">
                        Browse our curated collection and add prompts to export them in bulk.
                      </p>

                      <Button
                        variant="outline"
                        onClick={onClose}
                        className="rounded-xl px-6 h-11 font-bold border-2 hover:bg-indigo-500 hover:text-white hover:border-indigo-500 transition-all"
                      >
                        Start Browsing
                      </Button>
                    </motion.li>
                  ) : (
                    items.map((id, index) => {
                      const prompt = promptsMap.get(id);
                      return (
                      <motion.li
                        key={id}
                        layout={!prefersReducedMotion}
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95 }}
                        transition={{
                          duration: 0.3,
                          delay: index * 0.05,
                        }}
                        className="group flex items-center justify-between gap-4 p-4 rounded-2xl bg-neutral-50 dark:bg-neutral-900/50 border border-neutral-100 dark:border-neutral-800 hover:border-indigo-500/30 transition-all"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-bold truncate group-hover:text-indigo-500 transition-colors">
                            {prompt?.title ?? id}
                          </p>
                          <p className="text-xs font-bold uppercase tracking-widest text-neutral-400 mt-1">
                            {prompt?.category ?? "Unavailable in this catalog"}
                          </p>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 rounded-full opacity-0 group-hover:opacity-100 hover:bg-rose-500/10 hover:text-rose-500 transition-all"
                          onClick={() => removeItem(id)}
                          aria-label={`Remove ${prompt?.title ?? id} from basket`}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      </motion.li>
                      );
                    })
                  )}
                </AnimatePresence>
              </ul>
            </div>

            {/* Actions */}
            <AnimatePresence>
              {items.length > 0 && (
                <motion.div 
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 20 }}
                  className="p-6 border-t border-neutral-100 dark:border-neutral-800 space-y-3 bg-neutral-50/50 dark:bg-neutral-900/30"
                >
                  {hasUnavailableItems && (
                    <p className="text-xs text-neutral-500 dark:text-neutral-400">
                      Unavailable items stay in your basket. Template exports include the {basketPrompts.length} available {basketPrompts.length === 1 ? "prompt" : "prompts"}. Remove unavailable items to prepare the complete collection.
                    </p>
                  )}
                  <Button
                    ref={prepareButtonRef}
                    variant="outline"
                    className="w-full h-11 rounded-xl font-bold border-2"
                    onClick={() => { setPreparationStarted(true); setPreparing(true); }}
                    disabled={hasUnavailableItems || items.length > MAX_EXPORT_IDS}
                  >
                    <FileText className="h-4 w-4 mr-2" />
                    Prepare Prompts
                  </Button>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400">
                    Fill inputs and add context before copying or downloading. The options below export reusable templates.
                  </p>
                  <Button
                    variant="outline"
                    className="w-full h-11 rounded-xl font-bold border-2"
                    onClick={handleCreateWorkflow}
                    disabled={creatingWorkflow || hasUnavailableItems || items.length > MAX_WORKFLOW_STEPS}
                  >
                    <Workflow className="h-4 w-4 mr-2" />
                    {creatingWorkflow ? "Creating workflow…" : "Create workflow"}
                  </Button>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400">
                    Save these prompts as reusable steps, then reorder them and add handoff notes in Workflow Builder.
                  </p>
                  <Button
                    onClick={handleCopyInstallCommand}
                    disabled={basketPrompts.length === 0}
                    className={cn(
                      "w-full h-12 rounded-xl font-bold relative overflow-hidden transition-all duration-300 shadow-xl shadow-indigo-500/10",
                      copied ? "bg-emerald-500 hover:bg-emerald-600" : "bg-neutral-900 dark:bg-white dark:text-neutral-900"
                    )}
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {copied ? (
                        <motion.span key="check" initial={{ scale: 0 }} animate={{ scale: 1 }} className="flex items-center gap-2">
                          <Check className="h-5 w-5" />
                          Copied!
                        </motion.span>
                      ) : (
                        <motion.span key="copy" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex items-center gap-2">
                          <Terminal className="h-5 w-5 text-indigo-500" />
                          Copy Install Command
                        </motion.span>
                      )}
                    </AnimatePresence>
                    {/* Shimmer */}
                    <motion.div
                      animate={{ x: ["-100%", "200%"] }}
                      transition={{ duration: 3, repeat: Infinity, ease: "linear" }}
                      className="absolute inset-0 z-0 pointer-events-none bg-gradient-to-r from-transparent via-white/10 dark:via-black/5 to-transparent skew-x-12"
                    />
                  </Button>

                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="outline"
                      className="h-11 rounded-xl font-bold border-2 text-xs"
                      onClick={handleDownloadMarkdown}
                      disabled={exporting || basketPrompts.length === 0}
                    >
                      <FileText className="h-4 w-4 mr-2 text-sky-500" />
                      MD Files
                    </Button>
                    <Button
                      variant="outline"
                      className="h-11 rounded-xl font-bold border-2 text-xs"
                      onClick={handleDownloadSkills}
                      disabled={exporting || basketPrompts.length === 0}
                    >
                      <Package className="h-4 w-4 mr-2 text-amber-500" />
                      Skills ZIP
                    </Button>
                  </div>

                  {siteHasStorage() && (
                    <Button
                      variant="outline"
                      className="w-full h-11 rounded-xl font-bold border-2"
                      onClick={() => setSharing(true)}
                      disabled={hasUnavailableItems || items.length > MAX_COLLECTION_PROMPTS}
                    >
                      <Share2 className="h-4 w-4 mr-2" />
                      Share Collection
                    </Button>
                  )}
                  {siteHasStorage() && items.length > MAX_COLLECTION_PROMPTS && (
                    <p className="text-xs text-neutral-500">
                      Choose up to {MAX_COLLECTION_PROMPTS} prompts to share as one collection.
                    </p>
                  )}

                  <Button
                    variant="ghost"
                    className="w-full h-11 rounded-xl font-bold text-neutral-400 hover:text-rose-500 transition-colors"
                    onClick={handleClearBasket}
                  >
                    <Trash2 className="h-4 w-4 mr-2" />
                    Clear All
                  </Button>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
    {preparationStarted && (
      <PromptCollectionPreparation
        promptIds={items}
        promptsMap={promptsMap}
        title="My prompt collection"
        exportId="basket"
        renderContainer={(content) => (
          <Dialog open={isOpen && preparing} onOpenChange={setPreparing}>
            <DialogContent
              size="xl"
              className="max-h-[90vh] overflow-y-auto"
              closeButtonLabel="Back to basket"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                requestAnimationFrame(() => prepareButtonRef.current?.focus());
              }}
            >
              <DialogHeader>
                <DialogTitle>Prepare your basket</DialogTitle>
                <DialogDescription>Fill each prompt locally, then copy or download the complete prepared collection.</DialogDescription>
              </DialogHeader>
              {content}
            </DialogContent>
          </Dialog>
        )}
      />
    )}
    <ShareDialog
      key={selection}
      open={isOpen && sharing}
      onOpenChange={setSharing}
      contentType="collection"
      contentId="basket"
      contentTitle={collection.title}
      collection={collection}
      existingShare={existingShare}
      onShareCreated={(link) => {
        if (currentSelection.current === selection) setBasketShare({ selection, link });
      }}
      onShareRevoked={() => setBasketShare((current) =>
        current?.selection === selection && current.link.linkCode === existingShare?.linkCode ? null : current
      )}
    />
    </>,
    document.body
  );
}

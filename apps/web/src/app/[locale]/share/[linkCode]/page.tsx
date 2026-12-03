"use client";

/**
 * Public Share Page
 *
 * Shows shared prompts, bundles, workflows, and collections with public access.
 * Features:
 * - Password protection support
 * - View tracking
 * - Add shared prompts to the local basket
 * - Download Markdown and Claude skills
 * - Customize a separate local workflow draft
 */

import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import {
  Copy,
  Check,
  Lock,
  User,
  Calendar,
  Eye,
  ShoppingBasket,
  FileText,
  Package,
  GitFork,
  ArrowLeft,
  Sparkles,
  AlertCircle,
  Clock,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/components/ui/toast";
import { HistoryTracker } from "@/components/history/HistoryTracker";
import { WorkflowDetails } from "@/components/workflow-details";
import { PromptCollectionPreparation } from "@/components/PromptCollectionPreparation";
import { useRegistry } from "@/contexts/registry-context";
import { useBasket } from "@/hooks/use-basket";
import { cn } from "@/lib/utils";
import { trackEvent } from "@/lib/analytics";
import { copyToClipboard } from "@/lib/clipboard";
import { exportPromptCollection } from "@/lib/prompt-export";
import type { SharedBundle, SharedCollection, SharedWorkflow } from "@/lib/share-links/share-content";
import { defaultLocale, localizeHref } from "@/i18n/config";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import { generateBundleMarkdown, generateWorkflowMarkdown } from "@jeffreysprompts/core/export/markdown";
import { safeExportId } from "@/lib/export-request";
import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";

type ShareContent = Prompt | Bundle | Workflow | SharedBundle | SharedCollection | SharedWorkflow;

const WorkflowBuilder = dynamic(() => import("@/components/workflow-builder").then((module) => module.WorkflowBuilder));

// API response types
interface ShareLinkInfo {
  code: string;
  contentType: "prompt" | "bundle" | "workflow" | "collection";
  contentId: string;
  viewCount: number;
  expiresAt: string | null;
  createdAt: string;
}

interface ShareApiResponse {
  link: ShareLinkInfo;
  content: ShareContent;
}

// Internal state types
interface ShareData {
  linkCode: string;
  contentType: "prompt" | "bundle" | "workflow" | "collection";
  contentId: string | null;
  requiresPassword: boolean;
  isExpired: boolean;
  expiresAt: string | null;
  content: ShareContent | null;
  viewCount: number;
}

interface SharePresentation {
  kindLabel: string;
  bodyHeading: string;
  copyLabel: string;
  copyText: string;
  author: string | null;
  date: string | null;
  badges: string[];
  missingPromptIds: string[];
}

const CONTENT_TYPE_LABELS: Record<ShareLinkInfo["contentType"], string> = {
  prompt: "Prompt",
  bundle: "Bundle",
  workflow: "Workflow",
  collection: "Collection",
};

function isPromptContent(content: ShareContent): content is Prompt {
  return "content" in content;
}

function isBundleContent(content: ShareContent): content is Bundle | SharedBundle {
  return "promptIds" in content && "version" in content;
}

function isCollectionContent(content: ShareContent): content is SharedCollection {
  return "promptIds" in content && "prompts" in content && !isBundleContent(content);
}

function isWorkflowContent(content: ShareContent): content is Workflow | SharedWorkflow {
  return "steps" in content;
}

function getSharedPrompts(
  content: Bundle | SharedBundle | Workflow | SharedWorkflow,
  fallback: ReadonlyMap<string, Prompt>
): ReadonlyMap<string, Prompt> {
  return "prompts" in content
    ? new Map(content.prompts.map((prompt) => [prompt.id, prompt]))
    : fallback;
}

function sharedPromptIds(content: ShareContent): string[] {
  if (isPromptContent(content)) return [content.id];
  if (isBundleContent(content) || isCollectionContent(content)) return content.promptIds;
  return content.steps.map((step) => step.promptId);
}

function sharedWorkflowDraft(content: ShareContent): Workflow {
  return {
    id: `shared-${content.id}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 100).replace(/-+$/, ""),
    title: `My ${content.title}`.slice(0, 200),
    description: content.description,
    whenToUse: "whenToUse" in content ? [...(content.whenToUse ?? [])] : [],
    steps: isWorkflowContent(content)
      ? content.steps.map((step) => ({ ...step }))
      : sharedPromptIds(content).map((promptId, index) => ({
        id: `step-${index + 1}`, promptId,
        note: index === 0 && isBundleContent(content) ? content.workflow ?? "" : "",
      })),
  };
}

function getContentTypeLabel(contentType: ShareLinkInfo["contentType"]): string {
  return CONTENT_TYPE_LABELS[contentType];
}

function getSharePresentation(
  contentType: ShareLinkInfo["contentType"],
  content: ShareContent,
  promptsMap: ReadonlyMap<string, Prompt>
): SharePresentation {
  const kindLabel = getContentTypeLabel(contentType);

  if (isPromptContent(content)) {
    return {
      kindLabel,
      bodyHeading: "Prompt Content",
      copyLabel: "Copy Prompt",
      copyText: content.content,
      author: content.author,
      date: content.created,
      badges: [content.category, ...content.tags],
      missingPromptIds: [],
    };
  }

  if (isCollectionContent(content)) {
    // Use the authorized share response, even if this browser has an older catalog.
    const members = new Map(content.prompts.map((prompt) => [prompt.id, prompt]));
    const missingPromptIds = content.promptIds.filter((id) => !members.has(id));
    return {
      kindLabel,
      bodyHeading: "Collection Contents",
      copyLabel: "Copy Collection",
      copyText: missingPromptIds.length ? "" : generateBundleMarkdown(
        content.promptIds.map((id) => members.get(id)!), content.title
      ),
      author: null,
      date: null,
      badges: [`${content.promptIds.length} prompts`],
      missingPromptIds,
    };
  }

  if (isBundleContent(content)) {
    const authorizedPrompts = getSharedPrompts(content, promptsMap);
    const members = content.promptIds.map((id) => authorizedPrompts.get(id));
    const missingPromptIds = [...new Set(content.promptIds.filter((id) => !authorizedPrompts.has(id)))];
    return {
      kindLabel,
      bodyHeading: "Bundle Contents",
      copyLabel: "Copy Bundle",
      copyText: missingPromptIds.length ? "" : generateBundleMarkdown(
        members.filter((prompt): prompt is Prompt => prompt !== undefined), content
      ),
      author: content.author,
      date: content.updatedAt,
      badges: [`${content.promptIds.length} prompts`, `v${content.version}`],
      missingPromptIds,
    };
  }

  if (isWorkflowContent(content)) {
    const members = getSharedPrompts(content, promptsMap);
    const missingPromptIds = [...new Set(content.steps
      .filter((step) => !members.has(step.promptId))
      .map((step) => step.promptId))];
    return {
      kindLabel,
      bodyHeading: "Workflow",
      copyLabel: "Copy Workflow",
      copyText: missingPromptIds.length ? ""
        : generateWorkflowMarkdown(content, (id) => members.get(id)),
      author: null,
      date: null,
      badges: [`${content.steps.length} steps`],
      missingPromptIds,
    };
  }

  return {
    kindLabel,
    bodyHeading: `${kindLabel} Content`,
    copyLabel: `Copy ${kindLabel}`,
    copyText: "",
    author: null,
    date: null,
    badges: [],
    missingPromptIds: [],
  };
}

function formatDate(dateString: string): string {
  return new Date(dateString).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export default function SharePage() {
  const params = useParams();
  const linkCode = typeof params.linkCode === "string" ? params.linkCode : "";
  const locale = typeof params.locale === "string" ? params.locale : defaultLocale;
  // Unlocked content, passwords and pending operations belong to one link.
  // A client-side navigation must mount fresh state before the new API request.
  return <ShareLinkPage key={linkCode} linkCode={linkCode} locale={locale} />;
}

function ShareLinkPage({ linkCode, locale }: { linkCode: string; locale: string }) {
  const router = useRouter();
  const { promptsMap } = useRegistry();
  const { addItem, isInBasket } = useBasket();
  const { success, error: toastError } = useToast();
  const [copied, setCopied] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const [shareData, setShareData] = useState<ShareData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [isCustomizing, setIsCustomizing] = useState(false);
  const [editorMounted, setEditorMounted] = useState(false);
  const verification = useRef<AbortController | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const homeHref = localizeHref(locale, "/");
  const presentation = useMemo(() => shareData?.content
    ? getSharePresentation(shareData.contentType, shareData.content, promptsMap)
    : null, [shareData, promptsMap]);
  const selection = useMemo(() => {
    const content = shareData?.content;
    if (!content) return null;
    if (isPromptContent(content)) {
      return { ids: [content.id], prompts: new Map([[content.id, content]]) };
    }
    if (isCollectionContent(content)) {
      return { ids: content.promptIds, prompts: new Map(content.prompts.map((prompt) => [prompt.id, prompt])) };
    }
    if (isBundleContent(content)) return { ids: content.promptIds, prompts: getSharedPrompts(content, promptsMap) };
    return { ids: [...new Set(content.steps.map((step) => step.promptId))], prompts: getSharedPrompts(content, promptsMap) };
  }, [shareData, promptsMap]);
  const workflowDefinition = useMemo<Workflow | null>(() => {
    const content = shareData?.content;
    if (!content || !isWorkflowContent(content)) return null;
    // Resolved prompt bodies are separate from the portable, editable definition.
    return {
      id: content.id, title: content.title, description: content.description,
      steps: content.steps.map(({ id, promptId, note }) => ({ id, promptId, note })),
      whenToUse: content.whenToUse,
    };
  }, [shareData]);
  const workflowDraft = useMemo(() => shareData?.content
    ? sharedWorkflowDraft(shareData.content) : null, [shareData]);

  // Load share data from API
  useEffect(() => {
    const controller = new AbortController();
    const loadShareData = async () => {
      setIsLoading(true);

      try {
        const response = await fetch(`/api/share/${encodeURIComponent(linkCode)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (controller.signal.aborted) return;

        if (response.status === 404) {
          setShareData(null);
          setIsLoading(false);
          return;
        }

        if (response.status === 410) {
          // Expired
          const data = await response.json().catch(() => ({}));
          if (controller.signal.aborted) return;
          setShareData({
            linkCode,
            contentType: "prompt",
            contentId: null,
            requiresPassword: false,
            isExpired: true,
            expiresAt:
              typeof data.expiresAt === "string" ? data.expiresAt : null,
            content: null,
            viewCount: 0,
          });
          setIsLoading(false);
          return;
        }

        if (response.status === 401) {
          // Password required
          const data = await response.json();
          if (controller.signal.aborted) return;
          if (data.requiresPassword) {
            setShareData({
              linkCode,
              contentType: "prompt",
              contentId: null,
              requiresPassword: true,
              isExpired: false,
              expiresAt: null,
              content: null,
              viewCount: 0,
            });
            setIsLoading(false);
            return;
          }
        }

        if (!response.ok) {
          setShareData(null);
          setIsLoading(false);
          return;
        }

        const data: ShareApiResponse = await response.json();
        if (controller.signal.aborted) return;
        if (data.link.code !== linkCode) throw new Error("Unexpected share response");
        setShareData({
          linkCode: data.link.code,
          contentType: data.link.contentType,
          contentId: data.link.contentId,
          requiresPassword: false,
          isExpired: false,
          expiresAt: data.link.expiresAt,
          content: data.content,
          viewCount: data.link.viewCount,
        });
        trackEvent("share_view", { linkCode });
      } catch {
        if (!controller.signal.aborted) setShareData(null);
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    };

    if (linkCode) {
      void loadShareData();
    }
    return () => {
      controller.abort();
      verification.current?.abort();
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    };
  }, [linkCode]);

  const handleCopy = useCallback(async () => {
    if (!presentation?.copyText || presentation.missingPromptIds.length) return;
    const result = await copyToClipboard(presentation.copyText);
    if (result.success) {
      setCopied(true);
      if ("vibrate" in navigator) navigator.vibrate(50);
      success("Copied to clipboard", `${presentation.kindLabel} template copied`, { duration: 3000 });
      trackEvent("share_copy", { linkCode });
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 2000);
      return;
    }
    toastError("Failed to copy", "Please try again");
  }, [presentation, linkCode, success, toastError]);

  const handlePasswordSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (isVerifying) return;
      if (!password) {
        setPasswordError("Please enter a password");
        return;
      }

      setIsVerifying(true);
      setPasswordError("");
      const controller = new AbortController();
      verification.current?.abort();
      verification.current = controller;

      try {
        const response = await fetch(`/api/share/${encodeURIComponent(linkCode)}/verify`, {
          method: "POST",
          cache: "no-store",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password }),
        });
        if (controller.signal.aborted) return;

        if (response.status === 401) {
          setPasswordError("Incorrect password");
          setIsVerifying(false);
          return;
        }

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          if (controller.signal.aborted) return;
          setPasswordError(errorData.error || "Verification failed");
          setIsVerifying(false);
          return;
        }

        const data: ShareApiResponse = await response.json();
        if (controller.signal.aborted) return;
        if (data.link.code !== linkCode) throw new Error("Unexpected share response");
        setShareData({
          linkCode: data.link.code,
          contentType: data.link.contentType,
          contentId: data.link.contentId,
          requiresPassword: false,
          isExpired: false,
          expiresAt: data.link.expiresAt,
          content: data.content,
          viewCount: data.link.viewCount,
        });
        trackEvent("share_view", { linkCode, passwordProtected: true });
      } catch {
        if (!controller.signal.aborted) setPasswordError("Network error. Please try again.");
      } finally {
        if (!controller.signal.aborted) setIsVerifying(false);
        if (verification.current === controller) verification.current = null;
      }
    },
    [password, linkCode, isVerifying]
  );

  const handleAddToBasket = useCallback(() => {
    if (!selection || presentation?.missingPromptIds.length) return;
    const newIds = [...new Set(selection.ids)].filter((id) => !isInBasket(id));
    newIds.forEach(addItem);
    success(newIds.length ? "Added to basket" : "Already in your basket",
      newIds.length ? `${newIds.length} ${newIds.length === 1 ? "prompt" : "prompts"} added` : "Every prompt in this selection is already saved.");
    trackEvent("basket_add", { count: newIds.length, source: "share_page" });
  }, [selection, presentation, isInBasket, addItem, success]);

  const handleDownload = useCallback(async (format: "md" | "skill") => {
    if (!selection || presentation?.missingPromptIds.length || exporting) return;
    setExporting(true);
    try {
      const content = shareData?.content;
      // Preserve the bundle's guidance in one document. Workflow downloads
      // go through the preparation controls so required inputs are respected.
      const { blob, filename } = format === "md" && content && presentation?.copyText &&
        isBundleContent(content)
        ? {
          blob: new Blob([presentation.copyText], { type: "text/markdown; charset=utf-8" }),
          filename: `${await safeExportId(content.id)}.md`,
        }
        : await exportPromptCollection(selection.ids, format, selection.prompts);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      try { anchor.click(); }
      finally {
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 100);
      }
      success("Downloaded", format === "skill" ? "Skills are ready to install" : "Markdown files are ready");
      trackEvent("export", { format, count: selection.ids.length, source: "share_page" });
    } catch {
      toastError("Export failed", "Could not prepare this selection. Please try again.");
    } finally {
      setExporting(false);
    }
  }, [selection, presentation, shareData, exporting, success, toastError]);

  // Loading state
  if (isLoading) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
        <div className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
          <div className="animate-pulse space-y-6">
            <div className="h-8 w-2/3 rounded-lg bg-neutral-200 dark:bg-neutral-800" />
            <div className="h-4 w-1/2 rounded bg-neutral-200 dark:bg-neutral-800" />
            <div className="h-64 rounded-xl bg-neutral-200 dark:bg-neutral-800" />
          </div>
        </div>
      </div>
    );
  }

  // Not found
  if (!shareData) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
        <div className="mx-auto max-w-3xl px-4 py-16 text-center sm:px-6 lg:px-8">
          <div className="mb-6 flex h-16 w-16 mx-auto items-center justify-center rounded-full bg-neutral-100 dark:bg-neutral-800">
            <AlertCircle className="h-8 w-8 text-neutral-400" />
          </div>
          <h1 className="text-2xl font-bold text-neutral-900 dark:text-white">
            Share Link Not Found
          </h1>
          <p className="mt-2 text-neutral-600 dark:text-neutral-400">
            This link doesn&apos;t exist or has been removed.
          </p>
          <Button className="mt-6" onClick={() => router.push(homeHref)}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Go to Homepage
          </Button>
        </div>
      </div>
    );
  }

  // Expired
  if (shareData.isExpired) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
        <div className="mx-auto max-w-3xl px-4 py-16 text-center sm:px-6 lg:px-8">
          <div className="mb-6 flex h-16 w-16 mx-auto items-center justify-center rounded-full bg-amber-100 dark:bg-amber-900/30">
            <Clock className="h-8 w-8 text-amber-600 dark:text-amber-400" />
          </div>
          <h1 className="text-2xl font-bold text-neutral-900 dark:text-white">
            Share Link Expired
          </h1>
          {shareData.expiresAt ? (
            <p className="mt-2 text-neutral-600 dark:text-neutral-400">
              This share link expired on {formatDate(shareData.expiresAt)}.
            </p>
          ) : (
            <p className="mt-2 text-neutral-600 dark:text-neutral-400">
              This share link has expired.
            </p>
          )}
          <Button className="mt-6" onClick={() => router.push(homeHref)}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Go to Homepage
          </Button>
        </div>
      </div>
    );
  }

  // Password required
  if (shareData.requiresPassword) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
        <div className="mx-auto max-w-md px-4 py-16 sm:px-6 lg:px-8">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
          >
            <div className="text-center mb-8">
              <div className="mb-6 flex h-16 w-16 mx-auto items-center justify-center rounded-full bg-violet-100 dark:bg-violet-900/30">
                <Lock className="h-8 w-8 text-violet-600 dark:text-violet-400" />
              </div>
              <h1 className="text-2xl font-bold text-neutral-900 dark:text-white">
                Password Protected
              </h1>
              <p className="mt-2 text-neutral-600 dark:text-neutral-400">
                Enter the password to view this content.
              </p>
            </div>

            <Card>
              <CardContent className="pt-6">
                <form onSubmit={handlePasswordSubmit} className="space-y-4">
                  <Input
                    type="password"
                    placeholder="Enter password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    error={passwordError}
                    icon={<Lock className="h-4 w-4" />}
                    autoFocus
                  />
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={isVerifying}
                  >
                    {isVerifying ? "Verifying..." : "View Content"}
                  </Button>
                </form>
              </CardContent>
            </Card>

            <p className="mt-6 text-center text-sm text-neutral-500">
              Don&apos;t have the password?{" "}
              <Link href={homeHref} className="text-primary hover:underline">
                Explore other prompts
              </Link>
            </p>
          </motion.div>
        </div>
      </div>
    );
  }

  // Content view
  const content = shareData.content;
  if (!content || !presentation) return null;

  return (
    <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
      {shareData.contentId && (!workflowDefinition || shareData.contentId === workflowDefinition.id) ? (
        <HistoryTracker
          resourceType={shareData.contentType}
          resourceId={shareData.contentId}
          source="share_page"
        />
      ) : null}
      {/* Header */}
      <div className="border-b border-neutral-200 bg-white/80 backdrop-blur-lg dark:border-neutral-800 dark:bg-neutral-900/80">
        <div className="mx-auto max-w-3xl px-4 py-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between">
            <Link
              href={homeHref}
              className="inline-flex items-center gap-2 text-sm text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white"
            >
              <ArrowLeft className="h-4 w-4" />
              JeffreysPrompts.com
            </Link>
            <Badge variant="outline" className="gap-1">
              <Eye className="h-3 w-3" />
              {shareData.viewCount} views
            </Badge>
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 lg:px-8">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          {/* Title Section */}
          <div className="mb-8">
            <div className="mb-4 inline-flex items-center gap-2 rounded-full bg-violet-100 px-3 py-1 text-sm font-medium text-violet-700 dark:bg-violet-900/30 dark:text-violet-300">
              <Sparkles className="h-3.5 w-3.5" />
              Shared {presentation.kindLabel}
            </div>

            <h1 className="text-3xl font-bold text-neutral-900 dark:text-white sm:text-4xl">
              {content.title}
            </h1>
            <p className="mt-3 text-lg text-neutral-600 dark:text-neutral-400">
              {content.description}
            </p>

            {/* Author & Meta */}
            <div className="mt-6 flex flex-wrap items-center gap-4 text-sm text-neutral-600 dark:text-neutral-400">
              {presentation.author && (
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-full bg-neutral-100 dark:bg-neutral-800">
                    <User className="h-4 w-4 text-neutral-500" />
                  </div>
                  <span>{presentation.author}</span>
                </div>
              )}
              {presentation.date && (
                <div className="flex items-center gap-1.5">
                  <Calendar className="h-4 w-4" />
                  {formatDate(presentation.date)}
                </div>
              )}
            </div>

            {/* Tags */}
            {presentation.badges.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                {presentation.badges.map((badge, index) => (
                  <Badge
                    key={`${badge}-${index}`}
                    variant={index === 0 ? "outline" : "secondary"}
                    className={index === 0 ? "capitalize" : undefined}
                  >
                    {badge}
                  </Badge>
                ))}
              </div>
            )}
          </div>

          {/* Prompt Content */}
          <Card className="mb-8">
            <CardContent className="p-0">
              <div className="flex items-center justify-between border-b border-neutral-200 px-6 py-4 dark:border-neutral-700">
                <h2 className="text-lg font-semibold text-neutral-900 dark:text-white">
                  {presentation.bodyHeading}
                </h2>
                {!workflowDefinition && <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCopy}
                  disabled={!presentation.copyText || presentation.missingPromptIds.length > 0}
                  className={cn(
                    copied &&
                      "border-emerald-500 text-emerald-600 dark:text-emerald-400"
                  )}
                >
                  {copied ? (
                    <>
                      <Check className="mr-2 h-4 w-4" />
                      Copied!
                    </>
                  ) : (
                    <>
                      <Copy className="mr-2 h-4 w-4" />
                      Copy template
                    </>
                  )}
                </Button>}
              </div>
              <div className="p-6">
                {workflowDefinition && selection ? (
                  <WorkflowDetails workflow={workflowDefinition} promptSnapshot={selection.prompts} copyLabel="Copy Workflow" />
                ) : presentation.missingPromptIds.length ? (
                  <div role="status" className="text-sm text-amber-700 dark:text-amber-400">
                    <p>Some prompts in this shared {presentation.kindLabel.toLowerCase()} are unavailable in the current catalog.</p>
                    <p className="mt-2">Unavailable: {presentation.missingPromptIds.join(", ")}</p>
                    <p className="mt-2">Copying will be available when every prompt is available.</p>
                  </div>
                ) : selection ? (
                  <PromptCollectionPreparation
                    promptIds={selection.ids}
                    promptsMap={selection.prompts}
                    title={content.title}
                    exportId={content.id}
                    bundle={isBundleContent(content) ? content : undefined}
                    copyLabel={presentation.copyLabel}
                  />
                ) : (
                  <pre className="whitespace-pre-wrap font-mono text-sm leading-relaxed text-neutral-700 dark:text-neutral-300">
                    {presentation.copyText}
                  </pre>
                )}
              </div>
            </CardContent>
          </Card>

          {!workflowDefinition && (
            <p className="mb-4 text-sm text-muted-foreground">
              Template downloads keep the original placeholders. Use the preparation controls above to export your filled values.
            </p>
          )}
          {/* Action Buttons */}
          <div className="mb-8 flex flex-wrap items-center gap-3">
            {!workflowDefinition && presentation.missingPromptIds.length > 0 && (
              <Button size="lg" disabled>
                <Copy className="mr-2 h-5 w-5" />
                {presentation.copyLabel}
              </Button>
            )}
            <Button variant="outline" size="lg" onClick={handleAddToBasket} disabled={!selection || presentation.missingPromptIds.length > 0}>
              <ShoppingBasket className="mr-2 h-5 w-5" />
              Add to Basket
            </Button>
            {!workflowDefinition && <Button variant="outline" size="lg" onClick={() => void handleDownload("md")} disabled={exporting || !selection || presentation.missingPromptIds.length > 0}>
              <FileText className="mr-2 h-5 w-5" />
              Template Markdown
            </Button>}
            {!workflowDefinition && <Button variant="outline" size="lg" onClick={() => void handleDownload("skill")} disabled={exporting || !selection || presentation.missingPromptIds.length > 0}>
              <Package className="mr-2 h-5 w-5" />
              Template skills ZIP
            </Button>}
            <Button variant="outline" size="lg" onClick={() => {
              setEditorMounted(true);
              setIsCustomizing((value) => !value);
            }} aria-expanded={isCustomizing} aria-controls="shared-workflow-builder">
              <GitFork className="mr-2 h-5 w-5" />
              {isCustomizing ? "Hide workflow editor" : "Customize workflow"}
            </Button>
          </div>
          {workflowDefinition && (
            <p className="mb-8 text-sm text-muted-foreground">
              Use Customize workflow to make a separate draft here. You can also download
              editable JSON and import it in the{" "}
              <Link className="underline" href={localizeHref(locale, "/workflows")}>Workflow Builder</Link>.
            </p>
          )}

          {editorMounted && workflowDraft && (
            <Card id="shared-workflow-builder" className="mb-8" hidden={!isCustomizing} role="region" aria-label="Your workflow draft">
              <CardContent className="space-y-6 p-6">
                <div>
                  <h2 className="text-xl font-semibold">Your workflow draft</h2>
                  <p className="mt-2 text-sm text-muted-foreground">
                    Customize the steps, fill in prompt inputs, and export your workflow. The title, steps and handoff notes are saved as a separate draft in this browser. Prompt inputs stay in memory for this visit.
                  </p>
                </div>
                <WorkflowBuilder
                  initialWorkflow={workflowDraft}
                  draftStorageKey={`jfp-workflow-draft:shared:${linkCode}`}
                  additionalPrompts={selection?.prompts}
                />
              </CardContent>
            </Card>
          )}

          {/* CTA for non-authenticated users */}
          <Card className="bg-gradient-to-br from-violet-50 to-purple-50 dark:from-violet-950/50 dark:to-purple-950/50 border-violet-200 dark:border-violet-800">
            <CardContent className="py-6">
              <div className="flex flex-col items-center text-center sm:flex-row sm:text-left gap-4">
                <div className="flex-1">
                  <h3 className="text-lg font-semibold text-neutral-900 dark:text-white">
                    Discover More Prompts
                  </h3>
                  <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
                    Explore curated prompts for coding, writing,
                    and more.
                  </p>
                </div>
                <Button
                  onClick={() => router.push(homeHref)}
                  className="shrink-0 bg-violet-600 hover:bg-violet-700"
                >
                  Browse All Prompts
                </Button>
              </div>
            </CardContent>
          </Card>
        </motion.div>
      </div>
    </div>
  );
}

"use client";

/**
 * Community Prompt Detail Page
 *
 * Shows full prompt details with author info, ratings, and related prompts.
 */

import { useState, useCallback, useEffect, useMemo } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { useLocale } from "next-intl";
import { motion } from "framer-motion";
import Image from "next/image";
import {
  ArrowLeft,
  Copy,
  Check,
  Star,
  Eye,
  BookmarkPlus,
  Share2,
  User,
  Calendar,
  Tag,
  ThumbsUp,
  ThumbsDown,
  GitFork,
  Download,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { useRating } from "@/hooks/use-rating";
import { useAllRatings } from "@/hooks/useAllRatings";
import { RatingDisplay } from "@/components/ratings/RatingDisplay";
import { ReportDialog } from "@/components/reporting/ReportDialog";
import { CommunityBookmarkButton } from "@/components/swap-meet/CommunityBookmarkButton";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { trackEvent } from "@/lib/analytics";
import { trackHistoryView } from "@/lib/history/client";
import { copyToClipboard } from "@/lib/clipboard";
import { localizeHref } from "@/i18n/config";
import { CommunityPromptCard } from "@/components/swap-meet/CommunityPromptCard";
import { ClientDate } from "@/components/ClientDate";
import { PromptCollectionPreparation } from "@/components/PromptCollectionPreparation";
import type { CommunityPrompt } from "@/lib/swap-meet/types";
import { communityPromptToPrompt, getCommunityPrompt, getCommunityPromptSourceUrl, getRelatedCommunityPrompts } from "@/lib/swap-meet/data";
import { generatePromptMarkdown } from "@jeffreysprompts/core/export/markdown";
import { generateSkillMd } from "@jeffreysprompts/core/export/skill-document";

function formatNumber(num: number): string {
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return num.toString();
}

function formatDate(dateString: string): string {
  return new Date(dateString).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export default function CommunityPromptDetailPage() {
  const params = useParams();
  return <CommunityPromptDetail key={String(params.id)} promptId={String(params.id)} />;
}

function CommunityPromptDetail({ promptId }: { promptId: string }) {
  const router = useRouter();
  const locale = useLocale();
  const { success, error: toastError } = useToast();
  const [copied, setCopied] = useState(false);
  const prompt = getCommunityPrompt(promptId);
  const template = useMemo(() => prompt ? communityPromptToPrompt(prompt) : null, [prompt]);
  const sourceUrl = getCommunityPromptSourceUrl(promptId);
  const promptIds = useMemo(() => template ? [template.id] : [], [template]);
  const promptsMap = useMemo(() => new Map(template ? [[template.id, template]] : []), [template]);
  const templateDownloads = useMemo(() => template ? {
    markdown: "data:text/markdown;charset=utf-8," + encodeURIComponent(generatePromptMarkdown(template, { sourceUrl })),
    skill: "data:text/markdown;charset=utf-8," + encodeURIComponent(generateSkillMd(template, { sourceUrl })),
  } : null, [template, sourceUrl]);
  const { summary: ratingSummary, userRating, rate, remove, loading: ratingPending, error: ratingError, refresh: refreshRating } = useRating({
    contentType: "community-prompt", contentId: promptId, enabled: !!prompt,
  });
  const { summaries: relatedRatings, loading: relatedRatingsLoading, error: relatedRatingsError, refresh: refreshRelatedRatings } = useAllRatings({
    contentType: "community-prompt", fresh: true,
  });
  const relatedPrompts: CommunityPrompt[] = getRelatedCommunityPrompts(promptId);

  useEffect(() => {
    if (!prompt) return;
    trackHistoryView({
      resourceType: "community-prompt",
      resourceId: prompt.id,
      source: "swap_meet",
    });
  }, [prompt]);

  const handleCopy = useCallback(async () => {
    if (!prompt) return;
    const result = await copyToClipboard(prompt.content);
    if (result.success) {
      setCopied(true);
      if ("vibrate" in navigator) navigator.vibrate(50);
      success("Copied to clipboard", prompt.title, { duration: 3000 });
      trackEvent("prompt_copy", { id: prompt.id, source: "swap-meet-detail" });
      setTimeout(() => setCopied(false), 2000);
    } else {
      toastError("Failed to copy", "Please try again");
    }
  }, [prompt, success, toastError]);

  const handleShare = useCallback(async () => {
    const shareUrl = typeof window === "undefined" ? "" : window.location.href;
    if (!shareUrl) {
      toastError("Unable to share", "This page URL is not available yet.");
      return;
    }

    const result = await copyToClipboard(shareUrl);
    if (result.success) {
      success("Link copied", "Share link copied to clipboard", { duration: 3000 });
      trackEvent("share_copy", { id: promptId, source: "swap-meet-detail" });
      return;
    }

    toastError("Unable to share", "Please try again.");
  }, [promptId, success, toastError]);

  if (!prompt) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
        <div className="mx-auto max-w-4xl px-4 py-16 text-center sm:px-6 lg:px-8">
          <h1 className="text-2xl font-bold text-neutral-900 dark:text-white">
            Prompt not found
          </h1>
          <p className="mt-2 text-neutral-600 dark:text-neutral-400">
            The prompt you&apos;re looking for doesn&apos;t exist or has been removed.
          </p>
          <Button className="mt-6" onClick={() => router.push(localizeHref(locale, "/swap-meet"))}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Swap Meet
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
      {/* Header */}
      <div className="border-b border-neutral-200 bg-white/80 backdrop-blur-lg dark:border-neutral-800 dark:bg-neutral-900/80">
        <div className="mx-auto max-w-4xl px-4 py-4 sm:px-6 lg:px-8">
          <Link
            href={localizeHref(locale, "/swap-meet")}
            className="inline-flex items-center gap-2 text-sm text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Swap Meet
          </Link>
        </div>
      </div>

      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          {/* Title Section */}
          <div className="mb-8">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex-1">
                {prompt.featured && (
                  <Badge className="mb-3 gap-1 bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300">
                    <Star className="h-3 w-3" fill="currentColor" />
                    Featured
                  </Badge>
                )}
                <h1 className="text-3xl font-bold text-neutral-900 dark:text-white sm:text-4xl">
                  {prompt.title}
                </h1>
                <p className="mt-3 text-lg text-neutral-600 dark:text-neutral-400">
                  {prompt.description}
                </p>
              </div>
            </div>

            {/* Author & Meta */}
            <div className="mt-6 flex flex-wrap items-center gap-6 text-sm text-neutral-600 dark:text-neutral-400">
              <Link href={localizeHref(locale, "/user/" + prompt.author.username)}
                className="flex items-center gap-2 rounded-sm hover:underline">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-neutral-100 dark:bg-neutral-800">
                  {prompt.author.avatarUrl ? (
                    <Image
                      src={prompt.author.avatarUrl}
                      alt={prompt.author.displayName}
                      width={40}
                      height={40}
                      className="h-10 w-10 rounded-full"
                    />
                  ) : (
                    <User className="h-5 w-5 text-neutral-500" />
                  )}
                </div>
                <div>
                  <p className="font-medium text-neutral-900 dark:text-white">
                    {prompt.author.displayName}
                  </p>
                  <p className="text-xs">
                    @{prompt.author.username} · {prompt.author.reputation} rep
                  </p>
                </div>
              </Link>
              <div className="h-8 w-px bg-neutral-200 dark:bg-neutral-700" />
              <div className="flex items-center gap-1">
                <Calendar className="h-4 w-4" />
                <ClientDate date={prompt.createdAt} format="date" fallback={formatDate(prompt.createdAt)} />
              </div>
              <div className="flex items-center gap-1">
                {ratingSummary && ratingSummary.total > 0 ? (
                  <RatingDisplay contentType="community-prompt" contentId={prompt.id} summary={ratingSummary} />
                ) : (
                  <span>{ratingPending ? "Loading votes…"
                    : ratingError || !ratingSummary ? "Votes unavailable" : "No votes yet"}</span>
                )}
              </div>
            </div>

            {/* Stats Bar */}
            <div className="mt-6 flex flex-wrap items-center gap-6 rounded-xl bg-neutral-100 p-4 dark:bg-neutral-800/50">
              <div className="flex items-center gap-2">
                <Eye className="h-5 w-5 text-neutral-500" />
                <span className="font-semibold text-neutral-900 dark:text-white">
                  {formatNumber(prompt.stats.views)}
                </span>
                <span className="text-sm text-neutral-600 dark:text-neutral-400">views</span>
              </div>
              <div className="flex items-center gap-2">
                <Copy className="h-5 w-5 text-neutral-500" />
                <span className="font-semibold text-neutral-900 dark:text-white">
                  {formatNumber(prompt.stats.copies)}
                </span>
                <span className="text-sm text-neutral-600 dark:text-neutral-400">copies</span>
              </div>
              <div className="flex items-center gap-2">
                <BookmarkPlus className="h-5 w-5 text-neutral-500" />
                <span className="font-semibold text-neutral-900 dark:text-white">
                  {formatNumber(prompt.stats.saves)}
                </span>
                <span className="text-sm text-neutral-600 dark:text-neutral-400">saves</span>
              </div>
            </div>

            {/* Tags */}
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <Tag className="h-4 w-4 text-neutral-400" />
              <Badge variant="outline" className="capitalize">
                {prompt.category}
              </Badge>
              {prompt.tags.map((tag) => (
                <Badge key={tag} variant="secondary">
                  {tag}
                </Badge>
              ))}
            </div>
          </div>

          {/* Prompt Content */}
          <Card className="mb-8">
            <CardContent className="p-0">
              <div className="flex items-center justify-between border-b border-neutral-200 px-6 py-4 dark:border-neutral-700">
                <h2 className="text-lg font-semibold text-neutral-900 dark:text-white">
                  Prompt Content
                </h2>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleCopy}
                    className={cn(
                      copied && "border-emerald-500 text-emerald-600 dark:text-emerald-400"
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
                  </Button>
                </div>
              </div>
              <div className="p-6">
                <pre className="whitespace-pre-wrap font-mono text-sm leading-relaxed text-neutral-700 dark:text-neutral-300">
                  {prompt.content}
                </pre>
              </div>
            </CardContent>
          </Card>

          {/* Action Buttons */}
          <div className="mb-8 flex flex-wrap items-center gap-3">
            <Button size="lg" onClick={handleCopy}>
              {copied ? (
                <>
                  <Check className="mr-2 h-5 w-5" />
                  Copied!
                </>
              ) : (
                <>
                  <Copy className="mr-2 h-5 w-5" />
                  Copy Prompt Template
                </>
              )}
            </Button>
            <CommunityBookmarkButton id={prompt.id} />
            <Button variant="outline" size="lg" asChild>
              <Link href={localizeHref(locale, `/contribute?fork=${encodeURIComponent(prompt.id)}`)}>
                <GitFork className="mr-2 h-5 w-5" />
                Fork &amp; Edit
              </Link>
            </Button>
            <Button variant="outline" size="lg" onClick={handleShare}>
              <Share2 className="mr-2 h-5 w-5" />
              Share
            </Button>
          </div>

          {template && templateDownloads && (
            <>
              <div className="mb-8 space-y-3">
                <div className="flex flex-wrap gap-3">
                  <Button variant="outline" asChild>
                    <a download={`${template.id}.md`} href={templateDownloads.markdown}>
                      <Download className="mr-2 h-4 w-4" />
                      Download original Markdown
                    </a>
                  </Button>
                  <Button variant="outline" asChild>
                    <a download={`${template.id}.SKILL.md`} href={templateDownloads.skill}>
                      <Download className="mr-2 h-4 w-4" />
                      Download original SKILL.md
                    </a>
                  </Button>
                </div>
                <p className="text-sm text-neutral-600 dark:text-neutral-400">
                  Original downloads keep the reusable template. To install a skill, save the downloaded file as{" "}
                  <code className="break-all">.claude/skills/{template.id}/SKILL.md</code> in your project.
                </p>
              </div>
              <section aria-labelledby="prepare-community-prompt" className="mb-8">
                <Card>
                  <CardContent className="space-y-4 p-6">
                    <h2 id="prepare-community-prompt" className="text-xl font-semibold text-neutral-900 dark:text-white">
                      Prepare this prompt
                    </h2>
                    <PromptCollectionPreparation
                      title={template.title}
                      promptIds={promptIds}
                      promptsMap={promptsMap}
                      sourceUrl={sourceUrl}
                    />
                  </CardContent>
                </Card>
              </section>
            </>
          )}

          {/* Rating Section */}
          <Card className="mb-8">
            <CardContent className="p-6">
              <h3 className="mb-4 text-lg font-semibold text-neutral-900 dark:text-white">
                Was this prompt helpful?
              </h3>
              {ratingSummary && ratingSummary.total > 0 && (
                <RatingDisplay className="mb-4" contentType="community-prompt" contentId={prompt.id}
                  summary={ratingSummary} variant="detailed" />
              )}
              <div className="flex items-center gap-4">
                <Button
                  variant={userRating === "up" ? "default" : "outline"}
                  size="lg"
                  disabled={ratingPending}
                  aria-pressed={userRating === "up"}
                  onClick={() => void (userRating === "up" ? remove() : rate("up"))}
                  className={cn(
                    userRating === "up" && "bg-emerald-600 hover:bg-emerald-700"
                  )}
                >
                  <ThumbsUp className="mr-2 h-5 w-5" />
                  Yes, helpful
                </Button>
                <Button
                  variant={userRating === "down" ? "default" : "outline"}
                  size="lg"
                  disabled={ratingPending}
                  aria-pressed={userRating === "down"}
                  onClick={() => void (userRating === "down" ? remove() : rate("down"))}
                  className={cn(
                    userRating === "down" && "bg-red-600 hover:bg-red-700"
                  )}
                >
                  <ThumbsDown className="mr-2 h-5 w-5" />
                  Not helpful
                </Button>
                <div className="ml-auto">
                  <ReportDialog contentType="community-prompt" contentId={prompt.id}
                    contentTitle={prompt.title} triggerSize="sm" showLabel />
                </div>
              </div>
              {ratingError && (
                <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-sm text-red-600">
                  <p>{ratingError}</p>
                  <Button variant="outline" size="sm" onClick={() => void refreshRating()} disabled={ratingPending}>Reload ratings</Button>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Related Prompts */}
          {relatedPrompts.length > 0 && (
            <section>
              <h2 className="mb-6 text-2xl font-bold text-neutral-900 dark:text-white">
                Related Prompts
              </h2>
              {relatedRatingsError && (
                <div role="status" className="mb-4 flex flex-wrap items-center gap-3 text-sm">
                  <p>Related prompt votes could not be refreshed.</p>
                  <Button variant="outline" size="sm" onClick={() => void refreshRelatedRatings()} disabled={relatedRatingsLoading}>Retry related ratings</Button>
                </div>
              )}
              <div className="grid gap-6 sm:grid-cols-2">
                {relatedPrompts.map((relatedPrompt, index) => (
                  <CommunityPromptCard
                    key={relatedPrompt.id}
                    prompt={relatedPrompt}
                    index={index}
                    ratingSummary={relatedRatings[relatedPrompt.id] ?? null}
                    ratingsLoading={relatedRatingsLoading}
                    ratingsError={!!relatedRatingsError}
                    onClick={(p) => router.push(localizeHref(locale, `/swap-meet/${p.id}`))}
                  />
                ))}
              </div>
            </section>
          )}
        </motion.div>
      </div>
    </div>
  );
}

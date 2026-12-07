"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import { CheckCircle, ExternalLink, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/components/ui/toast";
import type { RatingContentType } from "@/lib/reviews/review-store";

interface ReportedReview {
  id: string;
  userId?: string;
  contentType: RatingContentType;
  contentId: string;
  displayName: string | null;
  rating: "up" | "down";
  content: string;
  createdAt: string;
  updatedAt: string;
  helpfulCount: number;
  notHelpfulCount: number;
  report: { reason: string | null; createdAt: string };
}

interface QueueResponse {
  success: true;
  reviews: ReportedReview[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  permissions: { canRestore: boolean; canRemove: boolean; canViewUser: boolean };
}

function errorMessage(status: number, message?: string): string {
  if (status === 401) return "Enter a valid administrator token above to load the review queue.";
  if (status === 403) return "Administrator access is unavailable or your role does not permit this action.";
  if (status === 503) return "Review storage is temporarily unavailable. Please try again.";
  return message ?? "Unable to load reported reviews.";
}

function contentPath(type: RatingContentType, id: string, locale: string): string | null {
  const section = type === "community-prompt" ? "swap-meet"
    : type === "prompt" ? "prompts" : type === "bundle" ? "bundles" : type === "workflow" ? "workflows" : null;
  if (!section) return null;
  return (locale === "en" ? "" : "/" + locale) + "/" + section + "/" + encodeURIComponent(id);
}

function formatTimestamp(value: string, locale: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown date" : date.toLocaleString(locale);
}

export function ReviewModerationQueue({ authHeaders }: { authHeaders: Record<string, string> }) {
  const locale = useLocale();
  const { error: toastError, success: toastSuccess } = useToast();
  const mounted = useRef(true);
  const loadController = useRef<AbortController | null>(null);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<QueueResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadController.current?.abort();
    };
  }, []);

  const loadReviews = useCallback(async () => {
    if (!mounted.current) return;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    setLoadError(null);
    setConfirmRemoveId(null);
    try {
      const params = new URLSearchParams({ page: String(page), limit: "20" });
      const response = await fetch("/api/admin/reviews?" + params.toString(), {
        headers: authHeaders, cache: "no-store", signal: controller.signal,
      });
      const payload = await response.json().catch(() => null);
      if (controller.signal.aborted || !mounted.current) return;
      if (!response.ok || !payload?.success || !Array.isArray(payload.reviews) ||
          !payload.pagination || !payload.permissions) {
        throw new Error(errorMessage(response.status, payload?.message));
      }
      const next = payload as QueueResponse;
      const lastPage = Math.max(1, next.pagination.totalPages);
      if (page > lastPage) {
        setData(null);
        setPage(lastPage);
        return;
      }
      setData(next);
    } catch (error) {
      if (controller.signal.aborted || !mounted.current) return;
      setData(null);
      setLoadError(error instanceof Error ? error.message : "Unable to load reported reviews.");
    } finally {
      if (!controller.signal.aborted && mounted.current) setLoading(false);
    }
  }, [page, authHeaders]);

  useEffect(() => {
    void loadReviews();
  }, [loadReviews]);

  const moderate = async (review: ReportedReview, action: "restore" | "remove") => {
    if (busyId || loading) return;
    setBusyId(review.id);
    try {
      const response = await fetch("/api/admin/reviews/" + encodeURIComponent(review.id), {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          action,
          expectedUpdatedAt: review.updatedAt,
          expectedReportedAt: review.report.createdAt,
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!mounted.current) return;
      if (response.status === 409 || response.status === 404) {
        toastError("Review changed", "The queue has been refreshed. Check the current review before acting.");
        await loadReviews();
        return;
      }
      if (!response.ok || !payload?.success) {
        throw new Error(errorMessage(response.status, payload?.message ?? "Unable to update this review."));
      }
      toastSuccess(action === "restore" ? "Review restored" : "Review removed",
        action === "restore" ? "The review is visible to readers again." : "The review and its votes were removed.");
      await loadReviews();
    } catch (error) {
      if (mounted.current) toastError("Action failed", error instanceof Error ? error.message : "Unable to update this review.");
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  return (
    <section className="space-y-4" aria-labelledby="written-review-moderation-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="written-review-moderation-heading" className="text-2xl font-bold text-neutral-900 dark:text-white">
            Reported written reviews
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Hidden reviews awaiting a decision, oldest report first.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {data && <Badge variant="secondary">{data.pagination.total} pending</Badge>}
          <Button variant="outline" size="sm" onClick={() => void loadReviews()} disabled={loading || Boolean(busyId)}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh reviews
          </Button>
        </div>
      </div>

      {loading && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading reported reviews…
        </p>
      )}
      {loadError && (
        <Card className="border-rose-200 dark:border-rose-500/30">
          <CardContent className="space-y-3 p-4">
            <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{loadError}</p>
            <Button size="sm" variant="outline" onClick={() => void loadReviews()}>Retry reviews</Button>
          </CardContent>
        </Card>
      )}
      {!loading && data?.reviews.length === 0 && (
        <Card>
          <CardContent className="flex items-center gap-3 p-6 text-sm text-muted-foreground">
            <CheckCircle className="h-5 w-5 text-emerald-500" />
            No reported written reviews are waiting for a decision.
          </CardContent>
        </Card>
      )}

      {data?.reviews.map((review) => {
        const href = contentPath(review.contentType, review.contentId, locale);
        const visitorHref = data.permissions.canViewUser && review.userId
          ? (locale === "en" ? "" : "/" + locale) + "/admin/users/" + encodeURIComponent(review.userId) + "/moderate"
          : null;
        const busy = loading || Boolean(busyId);
        return (
          <Card key={review.id}>
            <CardContent className="space-y-4 p-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <h3 className="font-semibold">{review.displayName || "Anonymous reviewer"}</h3>
                  {visitorHref && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>Review author: <code className="break-all">{review.userId}</code></span>
                      <Link
                        href={visitorHref}
                        className="underline underline-offset-2"
                        aria-label={`Review restrictions for visitor ${review.userId}`}
                      >
                        Visitor restrictions
                      </Link>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    <Badge variant="outline">{review.contentType}</Badge>
                    {href ? (
                      <Link href={href} className="inline-flex items-center gap-1 underline underline-offset-2">
                        {review.contentId}<ExternalLink className="h-3 w-3" />
                      </Link>
                    ) : <span>{review.contentId}</span>}
                  </div>
                </div>
                <Badge variant="secondary">{review.rating === "up" ? "Recommends" : "Does not recommend"}</Badge>
              </div>

              <p className="whitespace-pre-wrap break-words text-sm">{review.content}</p>
              <div className="rounded-md bg-amber-50 p-3 text-sm dark:bg-amber-500/10">
                <p className="font-medium">Report reason</p>
                <p className="mt-1 whitespace-pre-wrap break-words">{review.report.reason || "No reason supplied."}</p>
                <p className="mt-2 text-xs text-muted-foreground">
                  Reported {formatTimestamp(review.report.createdAt, locale)}
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                Written {formatTimestamp(review.createdAt, locale)}
                {" · "}{review.helpfulCount} helpful / {review.notHelpfulCount} not helpful votes
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void moderate(review, "restore")}
                  disabled={busy || !data.permissions.canRestore}
                >
                  <CheckCircle className="mr-2 h-4 w-4" /> Restore review
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => setConfirmRemoveId(review.id)}
                  disabled={busy || !data.permissions.canRemove}
                >
                  <Trash2 className="mr-2 h-4 w-4" /> Remove review
                </Button>
                {busyId === review.id && <span role="status" className="text-sm text-muted-foreground">Saving decision…</span>}
              </div>
              {!data.permissions.canRestore && !data.permissions.canRemove && (
                <p className="text-xs text-muted-foreground">Your role can view reports. A moderator or administrator must resolve them.</p>
              )}
              {confirmRemoveId === review.id && (
                <div className="space-y-3 rounded-md border border-rose-200 p-3 dark:border-rose-500/30">
                  <p className="text-sm">Permanently remove this review and its votes?</p>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="destructive" size="sm" disabled={busy} onClick={() => void moderate(review, "remove")}>
                      Confirm removal
                    </Button>
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRemoveId(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        );
      })}

      {data && data.pagination.totalPages > 1 && (
        <nav aria-label="Written review queue pages" className="flex items-center justify-between gap-3">
          <Button variant="outline" size="sm" disabled={page <= 1 || loading || Boolean(busyId)} onClick={() => setPage((current) => current - 1)}>
            Previous reviews
          </Button>
          <span className="text-sm text-muted-foreground">Page {page} of {data.pagination.totalPages}</span>
          <Button variant="outline" size="sm" disabled={page >= data.pagination.totalPages || loading || Boolean(busyId)} onClick={() => setPage((current) => current + 1)}>
            Next reviews
          </Button>
        </nav>
      )}
    </section>
  );
}

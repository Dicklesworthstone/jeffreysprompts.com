"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import {
  Flag,
  AlertTriangle,
  CheckCircle,
  XCircle,
  Eye,
  MessageSquare,
  Clock,
  Filter,
  RefreshCw,
  Square,
  CheckSquare,
  Loader2,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/components/ui/toast";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ReviewModerationQueue } from "@/components/reviews/ReviewModerationQueue";
import type {
  ReportPriority,
  ReportPriorityLevel,
  ReportSlaStatus,
} from "@/lib/reporting/report-store";

interface ModerationReport {
  id: string;
  version: string;
  contentType: string;
  contentId: string;
  contentTitle?: string;
  contentAuthor?: { id?: string; email?: string; name?: string };
  reporter?: { id?: string; email?: string; name?: string };
  reason: string;
  reasonLabel?: string;
  details?: string;
  status: "pending" | "reviewed" | "actioned" | "dismissed" | string;
  createdAt: string;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  action?: string | null;
  reviewNotes?: string | null;
  priority?: ReportPriority | null;
}

interface ReportsResponse {
  reports: ModerationReport[];
  stats: {
    pending: number;
    reviewed: number;
    actioned: number;
    dismissed: number;
  };
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

const EMPTY_STATS = {
  pending: 0,
  reviewed: 0,
  actioned: 0,
  dismissed: 0,
};

function formatAge(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  const ms = Date.now() - date.getTime();
  if (ms < 60000) return "just now";
  if (ms < 3600000) return `${Math.floor(ms / 60000)} min ago`;
  if (ms < 86400000) return `${Math.floor(ms / 3600000)} hours ago`;
  return `${Math.floor(ms / 86400000)} days ago`;
}

function formatAuthError(code?: string): string {
  switch (code) {
    case "admin_token_not_configured":
      return "Admin token not configured. Set JFP_ADMIN_TOKEN or enable JFP_ADMIN_DEV_BYPASS for local dev.";
    case "unauthorized":
      return "Enter a valid administrator token above to load the queue.";
    case "forbidden":
      return "Access denied. Your admin role lacks permission.";
    case "storage_unavailable":
    case "report_store_unavailable":
      return "Report storage is temporarily unavailable. Please retry.";
    default:
      return "Unable to load reports.";
  }
}

function decisionLabel(action: string): string {
  switch (action) {
    case "dismiss": return "Dismissed";
    case "warn": return "Warning decision recorded";
    case "remove": return "Removal decision recorded";
    case "ban": return "Ban decision recorded";
    default: return action;
  }
}

function reportActionError(payload: { error?: string; message?: string } | null): string {
  if (payload?.error === "storage_unavailable" || payload?.error === "report_store_unavailable") {
    return "Report storage is temporarily unavailable. The decision has not been confirmed. Refresh before retrying.";
  }
  if (payload?.error === "report_conflict" || payload?.error === "report_already_processed") {
    return "This report changed. Check the refreshed queue before recording another decision.";
  }
  return payload?.message ?? payload?.error ?? "The decision could not be confirmed. Refresh before retrying.";
}

function formatDuration(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatSla(deadlineAt?: string | null, status?: ReportSlaStatus): string {
  if (!deadlineAt || !status) return "SLA unknown";
  const deadlineMs = new Date(deadlineAt).getTime();
  if (Number.isNaN(deadlineMs)) return "SLA unknown";
  const deltaMs = deadlineMs - Date.now();
  const label = formatDuration(Math.abs(deltaMs));
  if (status === "breach") return `SLA breached ${label} ago`;
  return `SLA due in ${label}`;
}

function formatPriorityLabel(level: ReportPriorityLevel): string {
  switch (level) {
    case "critical":
      return "Critical";
    case "high":
      return "High";
    case "medium":
      return "Medium";
    default:
      return "Low";
  }
}

const ADMIN_TOKEN_STORAGE_KEY = "jfp_admin_token_v1";

export default function AdminModerationPage() {
  const [adminToken, setAdminToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [ready, setReady] = useState(false);
  const [accessRevision, setAccessRevision] = useState(0);

  useEffect(() => {
    try {
      const stored = window.sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) ?? "";
      setAdminToken(stored);
      setTokenInput(stored);
    } catch {
      // Moderation still works when browser storage is unavailable.
    } finally {
      setReady(true);
    }
  }, []);

  const authHeaders = useMemo<Record<string, string>>(
    (): Record<string, string> => {
      if (!adminToken) return {};
      return { "x-jfp-admin-token": adminToken };
    },
    [adminToken]
  );

  const applyToken = (token: string) => {
    const value = token.trim();
    setAdminToken(value);
    setTokenInput(value);
    // Remount both queues so clearing/changing access also clears private data.
    setAccessRevision((current) => current + 1);
    try {
      if (value) window.sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, value);
      else window.sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    } catch {
      // Keep access in memory for this page when session storage is unavailable.
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-bold text-neutral-900 dark:text-white">
          Content Moderation
        </h1>
        <p className="mt-1 text-neutral-600 dark:text-neutral-400">
          Review reports and resolve hidden written reviews.
        </p>
      </div>

      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-lg font-semibold">Administrator access</h2>
          <p className="text-sm text-muted-foreground">
            Your token authorizes moderation for this browser tab.
          </p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              applyToken(tokenInput);
            }}
          >
            <div className="min-w-56 flex-1 space-y-2">
              <label htmlFor="moderation-admin-token" className="text-sm font-medium">
                Admin token
              </label>
              <Input
                id="moderation-admin-token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={tokenInput}
                onChange={(event) => setTokenInput(event.target.value)}
                placeholder="Enter your administrator token"
                disabled={!ready}
              />
            </div>
            <Button type="submit" disabled={!ready || !tokenInput.trim()}>
              Apply token
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => applyToken("")}
              disabled={!ready || (!adminToken && !tokenInput)}
            >
              Clear token
            </Button>
          </form>
        </CardContent>
      </Card>

      {ready && (
        <div key={accessRevision} className="space-y-8">
          <ReviewModerationQueue authHeaders={authHeaders} />
          <ContentReportsPanel authHeaders={authHeaders} />
        </div>
      )}
    </div>
  );
}

function ContentReportsPanel({ authHeaders }: { authHeaders: Record<string, string> }) {
  const { error: toastError, success: toastSuccess } = useToast();
  const mounted = useRef(true);
  const loadController = useRef<AbortController | null>(null);
  const mutationController = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadController.current?.abort();
      mutationController.current?.abort();
    };
  }, []);
  const [reports, setReports] = useState<ModerationReport[]>([]);
  const [stats, setStats] = useState(EMPTY_STATS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actioningId, setActioningId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState<ReportsResponse["pagination"] | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [bulkNotes, setBulkNotes] = useState("");
  const [filters, setFilters] = useState({
    status: "all",
    contentType: "all",
    reason: "all",
    priority: "all",
  });

  // Bulk selection state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkActionLoading, setBulkActionLoading] = useState(false);
  const [showBulkConfirm, setShowBulkConfirm] = useState<{
    action: "dismiss" | "warn" | "remove";
    count: number;
  } | null>(null);

  const loadReports = useCallback(async () => {
    if (!mounted.current) return;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    setLoadError(null);

    try {
      const params = new URLSearchParams({
        status: filters.status,
        contentType: filters.contentType,
        reason: filters.reason,
        priority: filters.priority,
        sort: "priority",
        page: String(page),
        limit: "20",
      });
      const response = await fetch(`/api/admin/reports?${params.toString()}`, {
        cache: "no-store",
        headers: authHeaders,
        signal: controller.signal,
      });
      const payload = (await response.json().catch(() => null)) as ReportsResponse & { error?: string } | null;
      if (controller.signal.aborted || !mounted.current) return;

      if (!response.ok) {
        setReports([]);
        setStats(EMPTY_STATS);
        setPagination(null);
        setLoadError(formatAuthError(payload?.error));
        return;
      }

      if (!Array.isArray(payload?.reports) || !payload.stats || !payload.pagination) {
        throw new Error("Invalid report queue");
      }
      const lastPage = Math.max(1, payload.pagination.totalPages);
      if (page > lastPage) {
        setReports([]);
        setPagination(null);
        setPage(lastPage);
        return;
      }
      setReports(payload.reports);
      setStats(payload.stats);
      setPagination(payload.pagination);
    } catch {
      if (controller.signal.aborted || !mounted.current) return;
      setReports([]);
      setStats(EMPTY_STATS);
      setPagination(null);
      setLoadError("Unable to load reports.");
    } finally {
      if (!controller.signal.aborted && mounted.current) setLoading(false);
    }
  }, [filters, authHeaders, page]);

  const latestLoadReports = useRef(loadReports);
  useEffect(() => {
    latestLoadReports.current = loadReports;
    void loadReports();
  }, [loadReports]);

  // Clear selection when filters change or reports reload
  useEffect(() => {
    setSelectedIds(new Set());
    setShowBulkConfirm(null);
  }, [reports]);

  // Get pending report IDs for "select all" functionality
  const pendingReportIds = useMemo(
    () => reports.filter((r) => r.status === "pending").map((r) => r.id),
    [reports]
  );

  const allPendingSelected = pendingReportIds.length > 0 &&
    pendingReportIds.every((id) => selectedIds.has(id));

  const somePendingSelected = pendingReportIds.some((id) => selectedIds.has(id));

  const toggleSelectAll = useCallback(() => {
    if (allPendingSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(pendingReportIds));
    }
  }, [allPendingSelected, pendingReportIds]);

  const toggleSelectOne = useCallback((reportId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(reportId)) {
        next.delete(reportId);
      } else {
        next.add(reportId);
      }
      return next;
    });
  }, []);

  const handleBulkAction = useCallback(
    async (action: "dismiss" | "warn" | "remove") => {
      if (selectedIds.size === 0 || mutationController.current || loading) return;
      const selected = reports.filter(report => selectedIds.has(report.id));
      if (selected.length !== selectedIds.size || selected.some(report => !report.version || report.status !== "pending")) {
        setActionError("The selection changed. Check the refreshed queue before recording decisions.");
        await latestLoadReports.current();
        return;
      }

      const controller = new AbortController();
      mutationController.current = controller;
      setBulkActionLoading(true);
      setShowBulkConfirm(null);
      setActionError(null);

      try {
        const response = await fetch("/api/admin/moderation/bulk-action", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders },
          cache: "no-store",
          signal: controller.signal,
          body: JSON.stringify({
            items: selected.map(report => ({ reportId: report.id, expectedVersion: report.version })),
            action,
            reason: bulkNotes.trim() || `Bulk ${action} decision`,
          }),
        });
        const payload = await response.json().catch(() => null);
        if (!mounted.current || controller.signal.aborted) return;

        if (!response.ok) {
          const message = reportActionError(payload);
          setActionError(message);
          toastError("Decisions not confirmed", message);
          return;
        }

        const { summary } = payload;
        if (!summary || typeof summary.succeeded !== "number" || typeof summary.total !== "number") {
          throw new Error("Invalid decision receipt");
        }
        if (summary.succeeded < summary.total) {
          const failures = Array.isArray(payload.results)
            ? payload.results.filter((result: { success: boolean }) => !result.success) : [];
          const detail = failures.map((failure: { reportId: string; error?: string; message?: string }) => {
            const report = selected.find(item => item.id === failure.reportId);
            return `${report?.contentTitle || failure.reportId}: ${reportActionError(failure)}`;
          }).join(" ");
          const message = `${summary.succeeded} of ${summary.total} decisions recorded. ${detail || "Some reports changed. Check the refreshed queue before retrying."}`;
          setActionError(message);
          toastError("Some reports need another look", message);
        } else {
          toastSuccess("Decisions recorded", `${summary.succeeded} of ${summary.total} reports processed.`);
          setBulkNotes("");
        }

        setSelectedIds(new Set());
        await latestLoadReports.current();
      } catch {
        if (!mounted.current || controller.signal.aborted) return;
        const message = "The decisions could not be confirmed. Refresh the queue before retrying.";
        setActionError(message);
        toastError("Decisions not confirmed", message);
      } finally {
        if (mutationController.current === controller) mutationController.current = null;
        if (mounted.current && !controller.signal.aborted) setBulkActionLoading(false);
      }
    },
    [selectedIds, reports, loading, bulkNotes, authHeaders, toastError, toastSuccess]
  );

  const handleAction = useCallback(
    async (reportId: string, action: "dismiss" | "warn" | "remove" | "ban") => {
      if (mutationController.current || loading) return;
      const report = reports.find(item => item.id === reportId);
      if (!report?.version) {
        setActionError("This report changed. Check the refreshed queue before recording a decision.");
        await latestLoadReports.current();
        return;
      }
      const controller = new AbortController();
      mutationController.current = controller;
      setActioningId(reportId);
      setActionError(null);
      try {
        const response = await fetch("/api/admin/reports", {
          method: "PUT",
          headers: { "Content-Type": "application/json", ...authHeaders },
          cache: "no-store",
          signal: controller.signal,
          body: JSON.stringify({ reportId, expectedVersion: report.version, action, notes: notes[reportId]?.trim() || undefined }),
        });
        const payload = await response.json().catch(() => null);
        if (!mounted.current || controller.signal.aborted) return;

        if (!response.ok || !payload?.success) {
          const message = reportActionError(payload);
          setActionError(message);
          toastError("Decision not confirmed", message);
          if (response.status === 409 || response.status === 404) await latestLoadReports.current();
          return;
        }

        toastSuccess("Decision recorded", decisionLabel(action));
        setNotes(current => ({ ...current, [reportId]: "" }));
        await latestLoadReports.current();
      } catch {
        if (!mounted.current || controller.signal.aborted) return;
        const message = "The decision could not be confirmed. Refresh the queue before retrying; your notes are still here.";
        setActionError(message);
        toastError("Decision not confirmed", message);
      } finally {
        if (mutationController.current === controller) mutationController.current = null;
        if (mounted.current && !controller.signal.aborted) setActioningId(null);
      }
    },
    [reports, notes, loading, authHeaders, toastError, toastSuccess]
  );

  const viewReports = useMemo(
    () =>
      reports.map((report) => ({
        id: report.id,
        contentType: report.contentType,
        contentId: report.contentId,
        contentTitle: report.contentTitle ?? "Untitled content",
        reportedBy:
          report.reporter?.email ?? report.reporter?.name ?? "Anonymous",
        reason: report.reasonLabel ?? report.reason,
        details: report.details ?? "No additional details provided.",
        status: report.status,
        createdAt: formatAge(report.createdAt),
        contentAuthor:
          report.contentAuthor?.name ?? report.contentAuthor?.email ?? "Unknown author",
        priority: report.priority ?? null,
        reviewedAt: report.reviewedAt ?? null,
        reviewedBy: report.reviewedBy ?? null,
        action: report.action ?? null,
        reviewNotes: report.reviewNotes ?? null,
      })),
    [reports]
  );

  return (
    <section className="space-y-6" aria-labelledby="content-report-moderation-heading">
      {/* Page header */}
      <div>
        <h2 id="content-report-moderation-heading" className="text-2xl font-bold text-neutral-900 dark:text-white">
          Content reports
        </h2>
        <p className="mt-1 text-neutral-600 dark:text-neutral-400">
          Review reported content and record decisions for follow-up with the content owner.
        </p>
      </div>

      {/* Stats row */}
      {!loadError && <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <ModerationStatCard
          label="Pending Review"
          value={stats.pending}
          icon={Clock}
          variant="warning"
        />
        <ModerationStatCard
          label="Reviewed"
          value={stats.reviewed}
          icon={CheckCircle}
          variant="success"
        />
        <ModerationStatCard
          label="Dismissed"
          value={stats.dismissed}
          icon={XCircle}
          variant="default"
        />
        <ModerationStatCard
          label="Decisions recorded"
          value={stats.actioned}
          icon={Flag}
          variant="danger"
        />
      </div>}

      {/* Filter bar */}
      <Card>
        <CardContent className="p-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              {/* Select All checkbox */}
              <button
                type="button"
                onClick={toggleSelectAll}
                className="flex items-center gap-1 rounded p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                title={allPendingSelected ? "Deselect all" : "Select all pending"}
                aria-label={allPendingSelected ? "Deselect reports on this page" : "Select pending reports on this page"}
                disabled={loading || Boolean(actioningId) || bulkActionLoading || pendingReportIds.length === 0}
              >
                {allPendingSelected ? (
                  <CheckSquare className="h-5 w-5 text-violet-600 dark:text-violet-400" />
                ) : somePendingSelected ? (
                  <CheckSquare className="h-5 w-5 text-neutral-400" />
                ) : (
                  <Square className="h-5 w-5 text-neutral-400" />
                )}
              </button>
              <Filter className="h-4 w-4 text-neutral-400" />
              <span className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
                Filter:
              </span>
              <select
                aria-label="Filter reports by status"
                className="h-9 rounded-md border border-neutral-200 bg-white px-3 text-sm dark:border-neutral-800 dark:bg-neutral-900"
                value={filters.status}
                onChange={(event) => { setPage(1); setFilters((prev) => ({ ...prev, status: event.target.value })); }}
              >
                <option value="pending">Pending</option>
                <option value="reviewed">Reviewed</option>
                <option value="actioned">Actioned</option>
                <option value="dismissed">Dismissed</option>
                <option value="all">All</option>
              </select>
              <select
                aria-label="Filter reports by content type"
                className="h-9 rounded-md border border-neutral-200 bg-white px-3 text-sm dark:border-neutral-800 dark:bg-neutral-900"
                value={filters.contentType}
                onChange={(event) => { setPage(1); setFilters((prev) => ({ ...prev, contentType: event.target.value })); }}
              >
                <option value="all">All types</option>
                <option value="prompt">Prompts</option>
                <option value="community-prompt">Community prompts</option>
                <option value="profile">Author profiles</option>
                <option value="bundle">Bundles</option>
                <option value="workflow">Workflows</option>
                <option value="collection">Collections</option>
              </select>
              <select
                aria-label="Filter reports by reason"
                className="h-9 rounded-md border border-neutral-200 bg-white px-3 text-sm dark:border-neutral-800 dark:bg-neutral-900"
                value={filters.reason}
                onChange={(event) => { setPage(1); setFilters((prev) => ({ ...prev, reason: event.target.value })); }}
              >
                <option value="all">All reasons</option>
                <option value="spam">Spam</option>
                <option value="offensive">Inappropriate</option>
                <option value="copyright">Copyright</option>
                <option value="harmful">Harmful</option>
                <option value="other">Other</option>
              </select>
              <select
                aria-label="Filter reports by priority"
                className="h-9 rounded-md border border-neutral-200 bg-white px-3 text-sm dark:border-neutral-800 dark:bg-neutral-900"
                value={filters.priority}
                onChange={(event) => { setPage(1); setFilters((prev) => ({ ...prev, priority: event.target.value })); }}
              >
                <option value="all">All priorities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </div>
            <div className="flex items-center gap-2">
              {!loadError && <Badge
                variant="secondary"
                className="bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400"
              >
                {stats.pending} pending
              </Badge>}
              <Button
                variant="outline"
                size="sm"
                onClick={loadReports}
                disabled={loading || Boolean(actioningId) || bulkActionLoading}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                Refresh
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Bulk action toolbar */}
      {selectedIds.size > 0 && (
        <Card className="border-violet-200 bg-violet-50 dark:border-violet-500/30 dark:bg-violet-500/10">
          <CardContent className="space-y-4 p-4">
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className="bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-400">
                {selectedIds.size} selected
              </Badge>
              <span className="text-sm text-neutral-600 dark:text-neutral-400">
                Record a decision for the selected reports:
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/10"
                onClick={() => setShowBulkConfirm({ action: "dismiss", count: selectedIds.size })}
                disabled={bulkActionLoading}
              >
                {bulkActionLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <CheckCircle className="mr-2 h-4 w-4" />}
                Dismiss All
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-500/10"
                onClick={() => setShowBulkConfirm({ action: "warn", count: selectedIds.size })}
                disabled={bulkActionLoading}
              >
                {bulkActionLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <MessageSquare className="mr-2 h-4 w-4" />}
                Record warning decisions
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10"
                onClick={() => setShowBulkConfirm({ action: "remove", count: selectedIds.size })}
                disabled={bulkActionLoading}
              >
                {bulkActionLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <XCircle className="mr-2 h-4 w-4" />}
                Record removal decisions
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelectedIds(new Set())}
                disabled={bulkActionLoading}
              >
                Clear Selection
              </Button>
            </div>
            <div className="space-y-2">
              <label htmlFor="bulk-report-notes" className="text-sm font-medium">Bulk review notes (optional)</label>
              <Textarea id="bulk-report-notes" maxLength={2000} value={bulkNotes}
                onChange={event => setBulkNotes(event.target.value)} disabled={bulkActionLoading} rows={2} />
            </div>
          </CardContent>
        </Card>
      )}

      {/* Bulk action confirmation modal */}
      {showBulkConfirm && (
        <Card className="border-amber-200 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/10">
          <CardContent className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
              <span className="text-sm font-medium text-neutral-900 dark:text-white">
                Confirm bulk {showBulkConfirm.action}
              </span>
              <span className="text-sm text-neutral-600 dark:text-neutral-400">
                This will record {showBulkConfirm.count} {showBulkConfirm.action === "dismiss" ? "dismissal" : showBulkConfirm.action === "warn" ? "warning" : "removal"} decision{showBulkConfirm.count !== 1 ? "s" : ""}.
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowBulkConfirm(null)}
                disabled={bulkActionLoading}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                className={
                  showBulkConfirm.action === "dismiss"
                    ? "bg-emerald-600 text-white hover:bg-emerald-700"
                    : showBulkConfirm.action === "warn"
                    ? "bg-amber-600 text-white hover:bg-amber-700"
                    : "bg-red-600 text-white hover:bg-red-700"
                }
                onClick={() => handleBulkAction(showBulkConfirm.action)}
                disabled={bulkActionLoading}
              >
                {bulkActionLoading ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                Confirm {showBulkConfirm.action}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {loadError && (
        <Card>
          <CardContent className="flex flex-col gap-3 p-6">
            <p role="alert" className="text-sm text-neutral-700 dark:text-neutral-300">
              {loadError}
            </p>
            <div>
              <Button size="sm" onClick={loadReports}>
                Retry
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {actionError && <p role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm text-destructive">{actionError}</p>}
      {loading && <p role="status" className="text-sm text-muted-foreground">Loading content reports…</p>}

      {/* Reports queue */}
      <div className="space-y-4">
        {viewReports.map((report) => (
          <ReportCard
            key={report.id}
            report={report}
            onAction={handleAction}
            busy={loading || Boolean(actioningId) || bulkActionLoading}
            selected={selectedIds.has(report.id)}
            onToggleSelect={() => toggleSelectOne(report.id)}
            noteDraft={notes[report.id] ?? ""}
            onNotesChange={value => setNotes(current => ({ ...current, [report.id]: value }))}
          />
        ))}
      </div>

      {pagination && pagination.totalPages > 1 && (
        <nav aria-label="Content report pages" className="flex items-center justify-between gap-3">
          <Button variant="outline" aria-label="Previous content reports"
            disabled={loading || Boolean(actioningId) || bulkActionLoading || page <= 1}
            onClick={() => setPage(current => current - 1)}>Previous</Button>
          <span className="text-sm">Page {page} of {pagination.totalPages} · {pagination.total} reports</span>
          <Button variant="outline" aria-label="Next content reports"
            disabled={loading || Boolean(actioningId) || bulkActionLoading || page >= pagination.totalPages}
            onClick={() => setPage(current => current + 1)}>Next</Button>
        </nav>
      )}

      {/* Empty state */}
      {!loading && viewReports.length === 0 && !loadError && (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <CheckCircle className="h-12 w-12 text-emerald-500" />
            <h3 className="mt-4 text-lg font-semibold text-neutral-900 dark:text-white">
              No matching reports
            </h3>
            <p className="mt-1 text-neutral-600 dark:text-neutral-400">
              No content reports match the current filters.
            </p>
          </CardContent>
        </Card>
      )}
    </section>
  );
}

function ModerationStatCard({
  label,
  value,
  icon: Icon,
  variant = "default",
}: {
  label: string;
  value: number;
  icon: React.ComponentType<{ className?: string }>;
  variant?: "default" | "warning" | "success" | "danger";
}) {
  const colors = {
    default: "bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400",
    warning: "bg-amber-100 text-amber-600 dark:bg-amber-500/20 dark:text-amber-400",
    success: "bg-emerald-100 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-400",
    danger: "bg-red-100 text-red-600 dark:bg-red-500/20 dark:text-red-400",
  };

  return (
    <Card>
      <CardContent className="flex items-center gap-4 p-4">
        <div className={`rounded-lg p-2 ${colors[variant]}`}>
          <Icon className="h-5 w-5" />
        </div>
        <div>
          <p className="text-2xl font-bold text-neutral-900 dark:text-white">
            {value}
          </p>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">{label}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function ReportCard({
  report,
  onAction,
  busy,
  selected,
  onToggleSelect,
  noteDraft,
  onNotesChange,
}: {
  report: {
    id: string;
    contentType: string;
    contentId: string;
    contentTitle: string;
    reportedBy: string;
    reason: string;
    details: string;
    status: string;
    createdAt: string;
    contentAuthor: string;
    priority: ReportPriority | null;
    reviewedAt: string | null;
    reviewedBy: string | null;
    action: string | null;
    reviewNotes: string | null;
  };
  onAction: (reportId: string, action: "dismiss" | "warn" | "remove" | "ban") => void;
  busy: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  noteDraft: string;
  onNotesChange: (value: string) => void;
}) {
  const locale = useLocale();
  const section = report.contentType === "community-prompt" ? "swap-meet"
    : report.contentType === "profile" ? "user"
    : report.contentType === "prompt" ? "prompts"
    : report.contentType === "bundle" ? "bundles" : report.contentType === "workflow" ? "workflows" : null;
  const href = section
    ? (locale === "en" ? "" : "/" + locale) + "/" + section + "/" + encodeURIComponent(report.contentId)
    : null;
  const priority = report.priority;
  const priorityLevel: ReportPriorityLevel = priority?.level ?? "low";
  const priorityLabel = formatPriorityLabel(priorityLevel);

  const reasonColors: Record<string, string> = {
    "Spam or misleading content": "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400",
    "Copyright violation": "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-400",
    "Inappropriate or offensive": "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400",
    "Contains harmful content": "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400",
    "Other": "bg-neutral-100 text-neutral-700 dark:bg-neutral-700 dark:text-neutral-300",
  };

  const priorityColors: Record<ReportPriorityLevel, string> = {
    critical: "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400",
    high: "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400",
    medium: "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-400",
    low: "bg-neutral-100 text-neutral-700 dark:bg-neutral-700 dark:text-neutral-300",
  };

  const slaColors: Record<ReportSlaStatus, string> = {
    ok: "text-neutral-500",
    warning: "text-amber-600 dark:text-amber-400",
    breach: "text-red-600 dark:text-red-400",
  };

  const slaText = priority ? formatSla(priority.slaDeadlineAt, priority.slaStatus) : "SLA unknown";
  const slaClassName = priority ? slaColors[priority.slaStatus] : "text-neutral-500";

  const isPending = report.status === "pending";

  return (
    <Card role="article" aria-label={`Report: ${report.contentTitle}`} className={`${report.status === "pending" ? "border-amber-200 dark:border-amber-500/30" : ""} ${selected ? "ring-2 ring-violet-500 dark:ring-violet-400" : ""}`}>
      <CardContent className="p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          {/* Report info */}
          <div className="flex-1 space-y-3">
            <div className="flex items-start gap-3">
              {/* Selection checkbox */}
              {isPending && (
                <button
                  type="button"
                  onClick={onToggleSelect}
                  className="mt-2 flex-shrink-0 rounded p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  title={selected ? "Deselect" : "Select for bulk action"}
                  disabled={busy}
                  aria-label={`${selected ? "Deselect" : "Select"} report: ${report.contentTitle}`}
                >
                  {selected ? (
                    <CheckSquare className="h-5 w-5 text-violet-600 dark:text-violet-400" />
                  ) : (
                    <Square className="h-5 w-5 text-neutral-400" />
                  )}
                </button>
              )}
              <div className="rounded-lg bg-violet-100 p-2 text-violet-600 dark:bg-violet-500/20 dark:text-violet-400">
                <Flag className="h-5 w-5" />
              </div>
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <h3 className="font-semibold text-neutral-900 dark:text-white">
                    {report.contentTitle}
                  </h3>
                  <Badge variant="outline" className="text-xs">
                    {report.contentType}
                  </Badge>
                </div>
                <p className="text-sm text-neutral-600 dark:text-neutral-400">
                  by {report.contentAuthor}
                </p>
              </div>
            </div>

            <div className="ml-11 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {priority && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Badge className={priorityColors[priorityLevel]}>
                        {priorityLabel}
                      </Badge>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-xs text-xs">
                      <div className="space-y-1">
                        <div className="font-medium">Priority score: {priority.score}</div>
                        <div>Reports: {priority.reportCount} (+{priority.breakdown.reportCountScore})</div>
                        <div>Reason impact: +{priority.breakdown.reasonScore}</div>
                        <div>Age impact: +{priority.breakdown.ageScore}</div>
                        <div>Reporter boost: {priority.breakdown.reporterBoost >= 0 ? "+" : ""}{priority.breakdown.reporterBoost}</div>
                        <div>Author tier: {priority.authorTier} ({priority.breakdown.authorTierPenalty})</div>
                        {priority.breakdown.escalationBoost > 0 && (
                          <div>Escalation: +{priority.breakdown.escalationBoost}</div>
                        )}
                      </div>
                    </TooltipContent>
                  </Tooltip>
                )}
                {priority?.escalatedAt && (
                  <Badge
                    variant="outline"
                    className="border-red-300 text-red-600 dark:border-red-500/50 dark:text-red-400"
                  >
                    Escalated
                  </Badge>
                )}
                <Badge className={reasonColors[report.reason] ?? reasonColors["Other"]}>
                  {report.reason}
                </Badge>
                {report.status === "pending" && (
                  <Badge
                    variant="outline"
                    className="border-amber-300 text-amber-600 dark:border-amber-500/50 dark:text-amber-400"
                  >
                    <AlertTriangle className="mr-1 h-3 w-3" />
                    Pending
                  </Badge>
                )}
                {!isPending && <Badge variant="outline">{report.status === "actioned" ? "Decision recorded" : report.status === "dismissed" ? "Dismissed" : "Reviewed"}</Badge>}
              </div>

              <p className="text-sm text-neutral-600 dark:text-neutral-400">
                {report.details}
              </p>

              <div className="flex flex-wrap items-center gap-4 text-xs text-neutral-500">
                <span>Reported by: {report.reportedBy}</span>
                {priority && <span>Reports: {priority.reportCount}</span>}
                <span>{report.createdAt}</span>
                {priority && isPending && <span className={slaClassName}>{slaText}</span>}
              </div>
              {report.reviewedAt && <div className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
                <p>{report.action ? decisionLabel(report.action) : "Reviewed"} · {formatAge(report.reviewedAt)}
                  {report.reviewedBy ? ` by ${report.reviewedBy}` : ""}</p>
                {report.reviewNotes && <p className="whitespace-pre-wrap">{report.reviewNotes}</p>}
              </div>}
              {isPending && <div className="space-y-2">
                <label htmlFor={`report-notes-${report.id}`} className="text-sm font-medium">Review notes (optional)</label>
                <Textarea id={`report-notes-${report.id}`} aria-label={`Review notes for ${report.contentTitle}`}
                  maxLength={2000} rows={2} value={noteDraft} disabled={busy}
                  onChange={event => onNotesChange(event.target.value)} />
              </div>}
            </div>
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-2 lg:flex-col lg:items-end">
            {href ? <Button variant="outline" size="sm" asChild><Link href={href}>
              <Eye className="mr-2 h-4 w-4" />View Content
            </Link></Button> : <span className="text-xs text-muted-foreground">No public content preview</span>}
            {report.status === "pending" && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/10"
                  onClick={() => onAction(report.id, "dismiss")}
                  disabled={busy}
                >
                  <CheckCircle className="mr-2 h-4 w-4" />
                  Dismiss
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-500/10"
                  onClick={() => onAction(report.id, "warn")}
                  disabled={busy}
                >
                  <MessageSquare className="mr-2 h-4 w-4" />
                  Record warning decision
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10"
                  onClick={() => onAction(report.id, "remove")}
                  disabled={busy}
                >
                  <XCircle className="mr-2 h-4 w-4" />
                  Record removal decision
                </Button>
              </>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

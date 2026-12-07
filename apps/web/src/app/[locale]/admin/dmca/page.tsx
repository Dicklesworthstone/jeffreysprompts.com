"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileWarning, Gavel, RefreshCw, Search, Scale, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";

interface DmcaRequest {
  id: string;
  claimantName: string;
  claimantEmail: string;
  claimantAddress: string;
  copyrightedWorkDescription: string;
  copyrightedWorkUrl?: string | null;
  infringingContentUrl: string;
  signature: string;
  signatureDate: string;
  status: "pending" | "removed" | "counter_pending" | "restored" | "dismissed";
  createdAt: string;
  updatedAt: string;
  counterNoticeAt?: string | null;
  counterNoticeContent?: string | null;
  counterName?: string | null;
  counterEmail?: string | null;
  counterAddress?: string | null;
  counterSignature?: string | null;
  counterSignatureDate?: string | null;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  resolution?: string | null;
  reviewNotes?: string | null;
  strikeId?: string | null;
}

interface DmcaResponse {
  requests: DmcaRequest[];
  stats: Record<string, number>;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  canModerate: boolean;
}

const TOKEN_STORAGE_KEY = "jfp_admin_token_v1";

function responseError(payload: { error?: unknown } | null, fallback: string): string {
  switch (payload?.error) {
    case "unauthorized": return "Enter a valid administrator token above to load DMCA requests.";
    case "admin_token_not_configured": return "Administrator access has not been configured on this server.";
    case "forbidden": return "Your administrator role does not have permission for this action.";
    default: return typeof payload?.error === "string" ? payload.error : fallback;
  }
}

const STATUS_LABELS: Record<DmcaRequest["status"], string> = {
  pending: "Pending",
  removed: "Removed",
  counter_pending: "Counter notice",
  restored: "Restored",
  dismissed: "Dismissed",
};

const STATUS_BADGES: Record<DmcaRequest["status"], string> = {
  pending: "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400",
  removed: "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-400",
  counter_pending: "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300",
  restored: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400",
  dismissed: "bg-neutral-100 text-neutral-700 dark:bg-neutral-700 dark:text-neutral-300",
};

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export default function AdminDmcaPage() {
  const [ready, setReady] = useState(false);
  const [adminToken, setAdminToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [accessRevision, setAccessRevision] = useState(0);
  useEffect(() => {
    try {
      const token = window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
      setAdminToken(token);
      setTokenInput(token);
    } catch {
      // Access can stay in memory if browser storage is unavailable.
    } finally { setReady(true); }
  }, []);
  const authHeaders = useMemo<Record<string, string>>(
    (): Record<string, string> => adminToken ? { "x-jfp-admin-token": adminToken } : {}, [adminToken]
  );
  function applyToken(value: string) {
    const token = value.trim();
    setAdminToken(token);
    setTokenInput(token);
    // Clear private notices and cancel pending work whenever access changes.
    setAccessRevision(current => current + 1);
    try {
      if (token) window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      else window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch { /* The current tab can continue without persisted access. */ }
  }
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-foreground">DMCA requests</h1>
        <p className="mt-1 text-muted-foreground">Review takedown notices, counter-notices, and recorded decisions.</p>
      </div>
      <Card><CardContent className="space-y-3 p-6">
        <h2 className="text-lg font-semibold">Administrator access</h2>
        <p className="text-sm text-muted-foreground">Your token authorizes access for this browser tab.</p>
        <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
          event.preventDefault(); applyToken(tokenInput);
        }}>
          <div className="min-w-56 flex-1 space-y-2">
            <label htmlFor="dmca-admin-token" className="text-sm font-medium">Admin token</label>
            <Input id="dmca-admin-token" type="password" autoComplete="off" spellCheck={false}
              value={tokenInput} onChange={event => setTokenInput(event.target.value)}
              placeholder="Enter your administrator token" disabled={!ready} />
          </div>
          <Button type="submit" disabled={!ready || !tokenInput.trim()}>Apply token</Button>
          <Button type="button" variant="outline" disabled={!ready || (!adminToken && !tokenInput)}
            onClick={() => applyToken("")}>Clear token</Button>
        </form>
      </CardContent></Card>
      {ready && <DmcaQueue key={accessRevision} authHeaders={authHeaders} />}
    </div>
  );
}

function DmcaQueue({ authHeaders }: { authHeaders: Record<string, string> }) {
  const { error: toastError, success: toastSuccess } = useToast();
  const [requests, setRequests] = useState<DmcaRequest[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [canModerate, setCanModerate] = useState(false);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [pagination, setPagination] = useState<DmcaResponse["pagination"] | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Set<string>>(new Set());
  const mutation = useRef<AbortController | null>(null);
  const [filters, setFilters] = useState({
    status: "all",
    search: "",
  });

  const loadRequests = useCallback(() => setRevision(current => current + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setLoadError(null);
      setCanModerate(false);
      setRequests([]);
      try {
        const params = new URLSearchParams({ ...filters, page: String(page), limit: "20" });
        const response = await fetch(`/api/dmca?${params.toString()}`, {
          cache: "no-store", headers: authHeaders, signal: controller.signal,
        });
        const payload = await response.json().catch(() => null) as DmcaResponse & { error?: string } | null;
        if (controller.signal.aborted) return;
        if (!response.ok) throw new Error(responseError(payload, "Unable to load DMCA requests."));
        if (!Array.isArray(payload?.requests) || !payload.pagination || !payload.stats ||
            typeof payload.canModerate !== "boolean") throw new Error("Unable to read the DMCA queue. Please reload.");
        setRequests(payload.requests);
        setStats(payload.stats);
        setPagination(payload.pagination);
        setCanModerate(payload.canModerate);
        setConflicts(new Set());
        const lastPage = Math.max(1, payload.pagination.totalPages);
        if (page > lastPage) setPage(lastPage);
      } catch (error) {
        if (controller.signal.aborted) return;
        setStats({});
        setPagination(null);
        setLoadError(error instanceof Error ? error.message : "Unable to load DMCA requests.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [authHeaders, filters, page, revision]);
  useEffect(() => () => { mutation.current?.abort(); mutation.current = null; }, []);

  const totals = useMemo(() => {
    return {
      pending: stats.pending ?? 0,
      removed: stats.removed ?? 0,
      counter: stats.counter_pending ?? 0,
      restored: stats.restored ?? 0,
    };
  }, [stats]);

  const updateRequest = useCallback(
    async (notice: DmcaRequest, status: DmcaRequest["status"]) => {
      if (!canModerate || loading || mutation.current || conflicts.has(notice.id)) return;
      const controller = new AbortController();
      mutation.current = controller;
      setPendingId(notice.id);
      try {
        const response = await fetch("/api/dmca", {
          method: "PUT",
          cache: "no-store", signal: controller.signal,
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId: notice.id, status, expectedUpdatedAt: notice.updatedAt,
            reviewNotes: (notes[notice.id] ?? notice.reviewNotes ?? "").trim(),
          }),
        });
        const payload = (await response.json().catch(() => null)) as
          | { error?: string; request?: DmcaRequest }
          | null;

        if (controller.signal.aborted) return;
        if (!response.ok) {
          if (response.status === 409) setConflicts(current => new Set(current).add(notice.id));
          toastError(responseError(payload, "Unable to record this decision. Reload the queue before retrying."));
          return;
        }
        if (payload?.request?.id !== notice.id || payload.request.status !== status) {
          throw new Error("The saved decision could not be confirmed. Reload the queue before retrying.");
        }
        toastSuccess("DMCA decision recorded.");
        setNotes(current => { const next = { ...current }; delete next[notice.id]; return next; });
        loadRequests();
      } catch (error) {
        if (!controller.signal.aborted) toastError(error instanceof Error ? error.message : "Unable to record the decision.");
      } finally {
        if (mutation.current === controller) {
          mutation.current = null;
          setPendingId(null);
        }
      }
    },
    [authHeaders, canModerate, conflicts, loading, notes, loadRequests, toastError, toastSuccess]
  );

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">Record completed content actions and review notes here. Recording a decision does not remove or republish content automatically.</p>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardContent className="flex items-center gap-4 p-4">
            <div className="rounded-lg bg-amber-100 p-2 text-amber-600 dark:bg-amber-500/20 dark:text-amber-400">
              <Gavel className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Pending</p>
              <p className="text-2xl font-semibold text-foreground">{totals.pending}</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center gap-4 p-4">
            <div className="rounded-lg bg-rose-100 p-2 text-rose-600 dark:bg-rose-500/20 dark:text-rose-400">
              <FileWarning className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Removed</p>
              <p className="text-2xl font-semibold text-foreground">{totals.removed}</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center gap-4 p-4">
            <div className="rounded-lg bg-indigo-100 p-2 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Counter notices</p>
              <p className="text-2xl font-semibold text-foreground">{totals.counter}</p>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center gap-4 p-4">
            <div className="rounded-lg bg-emerald-100 p-2 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-400">
              <Scale className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Restored</p>
              <p className="text-2xl font-semibold text-foreground">{totals.restored}</p>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative flex-1 sm:max-w-md">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-400" />
            <Input
              type="search"
              aria-label="Search notices"
              maxLength={200}
              disabled={pendingId !== null}
              placeholder="Search by claimant, email, or URL..."
              className="pl-10"
              value={filters.search}
              onChange={(event) => { setPage(1); setFilters((prev) => ({ ...prev, search: event.target.value })); }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Status"
              disabled={pendingId !== null}
              className="h-9 rounded-md border border-neutral-200 bg-white px-3 text-sm dark:border-neutral-800 dark:bg-neutral-900"
              value={filters.status}
              onChange={(event) => { setPage(1); setFilters((prev) => ({ ...prev, status: event.target.value })); }}
            >
              <option value="all">All statuses</option>
              <option value="pending">Pending</option>
              <option value="removed">Removed</option>
              <option value="counter_pending">Counter notice</option>
              <option value="restored">Restored</option>
              <option value="dismissed">Dismissed</option>
            </select>
            <Button variant="outline" size="sm" onClick={loadRequests} disabled={loading || pendingId !== null}>
              <RefreshCw className="mr-2 h-4 w-4" />
              Refresh
            </Button>
          </div>
        </CardContent>
      </Card>

      {loadError && (
        <Card>
          <CardContent className="flex flex-col gap-3 p-6">
            <p role="alert" className="text-sm text-neutral-700 dark:text-neutral-300">{loadError}</p>
            <div>
              <Button size="sm" onClick={loadRequests}>
                Retry
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {loading && <p role="status" className="text-sm text-muted-foreground">Loading DMCA requests…</p>}
      {!loading && !loadError && !canModerate && <p className="text-sm text-muted-foreground">Your role can view notices. A moderator is required to record a decision.</p>}

      <div className="space-y-4">
        {requests.map((request) => (
          <Card key={request.id}>
            <CardContent className="space-y-4 p-6">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div className="space-y-2">
                  <div className="flex items-center gap-3">
                    <div className="rounded-lg bg-amber-100 p-2 text-amber-600 dark:bg-amber-500/20 dark:text-amber-400">
                      <Gavel className="h-4 w-4" />
                    </div>
                    <div>
                      <h3 className="text-lg font-semibold text-neutral-900 dark:text-white">
                        {request.claimantName}
                      </h3>
                      <p className="text-sm text-neutral-600 dark:text-neutral-400">
                        {request.claimantEmail}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                    <Badge className={STATUS_BADGES[request.status]}>
                      {STATUS_LABELS[request.status]}
                    </Badge>
                    {request.counterNoticeAt && (
                      <Badge variant="outline" className="border-indigo-300 text-indigo-600">
                        Counter notice received
                      </Badge>
                    )}
                    {request.strikeId && (
                      <Badge variant="outline" className="border-rose-300 text-rose-600">
                        Strike issued
                      </Badge>
                    )}
                    <span>Submitted {formatDate(request.createdAt)}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {canModerate && request.status === "pending" && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={loading || pendingId !== null || conflicts.has(request.id)}
                        onClick={() => void updateRequest(request, "removed")}
                      >
                        Record removal
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={loading || pendingId !== null || conflicts.has(request.id)}
                        onClick={() => void updateRequest(request, "dismissed")}
                      >
                        Dismiss
                      </Button>
                    </>
                  )}
                  {canModerate && (request.status === "removed" || request.status === "counter_pending") && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={loading || pendingId !== null || conflicts.has(request.id)}
                        onClick={() => void updateRequest(request, "restored")}
                      >
                        Record restoration
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={loading || pendingId !== null || conflicts.has(request.id)}
                        onClick={() => void updateRequest(request, "dismissed")}
                      >
                        Dismiss
                      </Button>
                    </>
                  )}
                </div>
              </div>

              <div className="space-y-2 text-sm text-neutral-600 dark:text-neutral-400">
                <div>
                  <span className="font-medium text-neutral-900 dark:text-neutral-200">
                    Infringing URL:
                  </span>{" "}
                  <a
                    href={request.infringingContentUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline decoration-amber-300 underline-offset-4"
                  >
                    {request.infringingContentUrl}
                  </a>
                </div>
                {request.copyrightedWorkUrl && (
                  <div>
                    <span className="font-medium text-neutral-900 dark:text-neutral-200">
                      Original work:
                    </span>{" "}
                    <a
                      href={request.copyrightedWorkUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="underline decoration-amber-300 underline-offset-4"
                    >
                      {request.copyrightedWorkUrl}
                    </a>
                  </div>
                )}
                <div>
                  <span className="font-medium text-neutral-900 dark:text-neutral-200">
                    Description:
                  </span>{" "}
                  {request.copyrightedWorkDescription}
                </div>
                <dl className="grid gap-1 rounded-lg bg-muted/50 p-3 text-sm">
                  <div><dt className="inline font-medium">Claimant address: </dt><dd className="inline whitespace-pre-wrap">{request.claimantAddress}</dd></div>
                  <div><dt className="inline font-medium">Signed by: </dt><dd className="inline">{request.signature} · {formatDate(request.signatureDate)}</dd></div>
                </dl>
                {request.counterNoticeContent && (
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-200">
                    <p className="font-medium">Counter notice</p>
                    <p className="mt-1">{request.counterNoticeContent}</p>
                    {request.counterName && (
                      <p className="mt-2 text-xs text-indigo-600 dark:text-indigo-300">
                        Filed by {request.counterName}{request.counterEmail ? ` (${request.counterEmail})` : ""}
                      </p>
                    )}
                    {request.counterAddress && <p className="mt-1 whitespace-pre-wrap">{request.counterAddress}</p>}
                    {request.counterSignature && <p className="mt-1">Signed by {request.counterSignature}{request.counterSignatureDate ? ` · ${formatDate(request.counterSignatureDate)}` : ""}</p>}
                  </div>
                )}
                {canModerate && ["pending", "removed", "counter_pending"].includes(request.status) ? (
                  <div className="space-y-2">
                    <label htmlFor={`dmca-notes-${request.id}`} className="text-sm font-medium">Review notes</label>
                    <Textarea id={`dmca-notes-${request.id}`} rows={3} maxLength={2000}
                      disabled={pendingId !== null}
                      value={notes[request.id] ?? request.reviewNotes ?? ""}
                      onChange={event => setNotes(current => ({ ...current, [request.id]: event.target.value }))} />
                    <p className="text-xs text-muted-foreground">Notes are saved with your next decision.</p>
                  </div>
                ) : request.reviewNotes ? <p className="whitespace-pre-wrap"><strong>Review notes: </strong>{request.reviewNotes}</p> : null}
                {request.resolvedAt && <p className="text-xs">Decision recorded {formatDate(request.resolvedAt)}{request.resolvedBy ? ` by ${request.resolvedBy}` : ""}</p>}
                {pendingId === request.id && <p role="status">Recording decision…</p>}
                {conflicts.has(request.id) && (
                  <div role="alert" className="space-y-2">
                    <p>This notice changed while you were reviewing it. Your notes are preserved. Reload the queue before deciding again.</p>
                    <Button type="button" variant="outline" size="sm" onClick={loadRequests}>Reload queue</Button>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {pagination && !loadError && <nav aria-label="DMCA queue pages" className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Page {page} of {Math.max(1, pagination.totalPages)} · {pagination.total} notices</p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={loading || pendingId !== null || page <= 1}
            onClick={() => setPage(current => current - 1)}>Previous page</Button>
          <Button type="button" variant="outline" disabled={loading || pendingId !== null || page >= pagination.totalPages}
            onClick={() => setPage(current => current + 1)}>Next page</Button>
        </div>
      </nav>}

      {!loading && requests.length === 0 && !loadError && (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12 text-center">
            <ShieldCheck className="h-12 w-12 text-emerald-500" />
            <h3 className="mt-4 text-lg font-semibold text-neutral-900 dark:text-white">
              No DMCA requests
            </h3>
            <p className="mt-1 text-neutral-600 dark:text-neutral-400">
              New takedown notices will appear here.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

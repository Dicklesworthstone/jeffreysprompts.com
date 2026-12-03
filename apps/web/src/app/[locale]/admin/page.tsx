"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import { AlertTriangle, ArrowUpRight, BookOpen, Flag, LifeBuoy, MessageSquare, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { adminDashboardSchema, type AdminDashboardData } from "@/lib/admin/dashboard";
import { localizeHref } from "@/i18n/config";

const TOKEN_STORAGE_KEY = "jfp_admin_token_v1";

function formatDate(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function responseError(payload: unknown): string {
  const code = payload && typeof payload === "object" && "error" in payload ? payload.error : null;
  switch (code) {
    case "unauthorized": return "Enter a valid administrator token to load the dashboard.";
    case "forbidden": return "Your administrator role does not have permission to view this dashboard.";
    case "admin_token_not_configured": return "Administrator access has not been configured on this server.";
    default: return "Unable to load the dashboard. Please try again.";
  }
}

export default function AdminDashboardPage() {
  const locale = useLocale();
  const [ready, setReady] = useState(false);
  const [adminToken, setAdminToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [accessRevision, setAccessRevision] = useState(0);

  useEffect(() => {
    try {
      const token = window.sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? "";
      setAdminToken(token);
      setTokenInput(token);
    } catch {
      // Access remains usable in memory when browser storage is unavailable.
    } finally {
      setReady(true);
    }
  }, []);

  const authHeaders = useMemo<Record<string, string>>(
    (): Record<string, string> => adminToken ? { "x-jfp-admin-token": adminToken } : {}, [adminToken]
  );

  function applyToken(value: string) {
    const token = value.trim();
    setAdminToken(token);
    setTokenInput(token);
    // A new access context must discard private data and in-flight responses.
    setAccessRevision(current => current + 1);
    try {
      if (token) window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      else window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // The current tab can continue without persisted access.
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-violet-600 dark:text-violet-400">
          <ShieldCheck className="size-4" /> Site operations
        </div>
        <h1 className="text-3xl font-bold text-foreground">Dashboard</h1>
        <p className="mt-1 text-muted-foreground">Your catalog, moderation queues, and support inbox in one place.</p>
      </div>

      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-lg font-semibold">Administrator access</h2>
          <p className="text-sm text-muted-foreground">Your token authorizes access for this browser tab.</p>
          <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
            event.preventDefault();
            applyToken(tokenInput);
          }}>
            <div className="min-w-48 flex-1 space-y-2">
              <label htmlFor="dashboard-admin-token" className="text-sm font-medium">Admin token</label>
              <Input id="dashboard-admin-token" type="password" autoComplete="off" spellCheck={false}
                value={tokenInput} onChange={event => setTokenInput(event.target.value)}
                placeholder="Enter your administrator token" disabled={!ready} />
            </div>
            <Button type="submit" disabled={!ready || !tokenInput.trim()}>Apply token</Button>
            <Button type="button" variant="outline" disabled={!ready || (!adminToken && !tokenInput)}
              onClick={() => applyToken("")}>Clear token</Button>
          </form>
        </CardContent>
      </Card>

      {ready && <DashboardSnapshot key={accessRevision} authHeaders={authHeaders} locale={locale} />}
    </div>
  );
}

function DashboardSnapshot({ authHeaders, locale }: { authHeaders: Record<string, string>; locale: string }) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<AdminDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const response = await fetch("/api/admin/stats", {
          headers: authHeaders, cache: "no-store", signal: controller.signal,
        });
        const payload: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setData(null);
          setError(responseError(payload));
          return;
        }
        const parsed = adminDashboardSchema.safeParse(payload);
        if (!parsed.success) throw new Error("Invalid dashboard response");
        setData(parsed.data);
      } catch {
        if (controller.signal.aborted) return;
        setData(null);
        setError("Unable to load the dashboard. Please try again.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [authHeaders, revision]);

  const href = (path: string) => localizeHref(locale, path);
  const reports = data?.queues.reports.data;
  const reviews = data?.queues.reviews.data;
  const support = data?.queues.support.data;

  return (
    <section aria-label="Dashboard snapshot" aria-busy={loading} className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-sm text-muted-foreground">
          {loading ? "Refreshing dashboard…" : data ? <>Last refreshed <time dateTime={data.generatedAt}>{formatDate(data.generatedAt)}</time></> : "Dashboard not loaded"}
        </p>
        <Button variant="outline" onClick={() => setRevision(current => current + 1)} disabled={loading}>
          <RefreshCw className={`mr-2 size-4 ${loading ? "animate-spin" : ""}`} /> Refresh dashboard
        </Button>
      </div>

      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">{error}</div>}
      {loading && !data && <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-hidden="true">
        {[0, 1, 2, 3].map(index => <div key={index} className="h-36 animate-pulse rounded-xl bg-muted" />)}
      </div>}

      {data && <>
        {data.status === "degraded" && <div role="alert" className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <p>Some queues are temporarily unavailable. Available counts are shown below; refresh to try again.</p>
        </div>}

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Metric title="Catalog prompts" count={data.catalog.prompts} subtitle="Ready to browse and export" href={href("/")} icon={<BookOpen className="size-5" />} />
          <Metric title="Pending content reports" count={reports?.counts.pending ?? null} subtitle="Awaiting a moderation decision" href={href("/admin/moderation#content-report-moderation-heading")} icon={<Flag className="size-5" />} />
          <Metric title="Reported reviews" count={reviews?.pending ?? null} subtitle="Hidden reviews awaiting a decision" href={href("/admin/moderation#written-review-moderation-heading")} icon={<MessageSquare className="size-5" />} />
          <Metric title="Open support tickets" count={support ? support.counts.open + support.counts.pending : null} subtitle="Open or pending conversations" href={href("/admin/tickets")} icon={<LifeBuoy className="size-5" />} />
        </div>

        <Card>
          <CardHeader><CardTitle>Published catalog</CardTitle></CardHeader>
          <CardContent>
            <div className="grid gap-3 sm:grid-cols-3">
              {([
                ["Prompts", data.catalog.prompts, "/"],
                ["Bundles", data.catalog.bundles, "/bundles"],
                ["Workflows", data.catalog.workflows, "/workflows"],
              ] as const).map(([label, count, path]) => <Link key={label} href={href(path)} className="flex items-center justify-between rounded-lg border p-4 transition-colors hover:bg-muted/50">
                <div><p className="text-2xl font-semibold tabular-nums">{count.toLocaleString()}</p><p className="text-sm text-muted-foreground">{label}</p></div>
                <ArrowUpRight className="size-4 text-muted-foreground" />
              </Link>)}
            </div>
          </CardContent>
        </Card>

        <div className="grid gap-6 xl:grid-cols-3">
          <Queue title="Content reports" description="Most recent pending reports" available={Boolean(reports)} href={href("/admin/moderation#content-report-moderation-heading")} linkLabel="Open moderation queue"
            summary={reports ? `${reports.counts.pending} pending · ${reports.counts.reviewed + reports.counts.actioned + reports.counts.dismissed} processed` : undefined}
            empty="No content reports are waiting for review."
            items={reports?.recent.map(report => ({
              key: report.id, title: report.title, detail: `${report.reason} · ${report.priority} priority`, date: report.createdAt,
            })) ?? []} />
          <Queue title="Review moderation" description="Oldest reported reviews first" available={Boolean(reviews)} href={href("/admin/moderation#written-review-moderation-heading")} linkLabel="Open review moderation"
            summary={reviews ? `${reviews.pending} awaiting a decision` : undefined}
            empty="No written reviews are waiting for moderation."
            items={reviews?.oldest.map((review, index) => ({
              key: `${review.contentType}:${review.contentId}:${review.reportedAt}:${index}`, title: review.title,
              detail: `Reported ${review.contentType} review`, date: review.reportedAt,
            })) ?? []} />
          <Queue title="Support inbox" description="Recently updated conversations" available={Boolean(support)} href={href("/admin/tickets")} linkLabel="Open support inbox"
            summary={support ? `${support.counts.open} open · ${support.counts.pending} pending · ${support.counts.resolved} resolved · ${support.counts.closed} closed` : undefined}
            empty="No support conversations yet."
            items={support?.recent.map(ticket => ({
              key: ticket.ticketNumber, title: ticket.subject, detail: `${ticket.ticketNumber} · ${ticket.status} · ${ticket.priority} priority`, date: ticket.updatedAt,
            })) ?? []} />
        </div>
      </>}
    </section>
  );
}

function Metric({ title, count, subtitle, href, icon }: {
  title: string; count: number | null; subtitle: string; href: string; icon: ReactNode;
}) {
  return <Card>
    <CardContent className="p-5">
      <div className="mb-4 flex items-center justify-between text-violet-600 dark:text-violet-400">
        {icon}<Link href={href} aria-label={`Open ${title.toLowerCase()}`} className="rounded p-2 hover:bg-muted"><ArrowUpRight className="size-4" /></Link>
      </div>
      <p className={`font-semibold tabular-nums ${count === null ? "text-lg text-amber-700 dark:text-amber-400" : "text-3xl"}`}>{count === null ? "Unavailable" : count.toLocaleString()}</p>
      <h2 className="mt-1 text-sm font-medium">{title}</h2>
      <p className="mt-1 text-xs text-muted-foreground">{count === null ? "Refresh to check this queue again" : subtitle}</p>
    </CardContent>
  </Card>;
}

function Queue({ title, description, available, href, linkLabel, summary, empty, items }: {
  title: string; description: string; available: boolean; href: string; linkLabel: string;
  summary?: string; empty: string;
  items: Array<{ key: string; title: string; detail: string; date: string }>;
}) {
  return <Card className="flex flex-col" role="region" aria-label={title}>
    <CardHeader className="space-y-2">
      <div className="flex items-center justify-between gap-2"><CardTitle>{title}</CardTitle>{!available && <Badge variant="outline">Unavailable</Badge>}</div>
      <p className="text-xs text-muted-foreground">{description}</p>
      {summary && <p className="text-sm font-medium">{summary}</p>}
    </CardHeader>
    <CardContent className="flex flex-1 flex-col gap-4">
      {!available ? <p className="text-sm text-muted-foreground">This queue could not be loaded. Refresh to try again.</p>
        : items.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p>
        : <ul className="space-y-4">{items.map(item => <li key={item.key} className="space-y-1 border-b pb-3 last:border-0 last:pb-0">
          <p className="break-words text-sm font-medium">{item.title}</p>
          <p className="break-words text-xs text-muted-foreground">{item.detail}</p>
          <time dateTime={item.date} className="block text-xs text-muted-foreground">{formatDate(item.date)}</time>
        </li>)}</ul>}
      <Link href={href} className="mt-auto inline-flex items-center gap-2 pt-2 text-sm font-medium text-violet-600 hover:underline dark:text-violet-400">
        {linkLabel}<ArrowUpRight className="size-4" />
      </Link>
    </CardContent>
  </Card>;
}

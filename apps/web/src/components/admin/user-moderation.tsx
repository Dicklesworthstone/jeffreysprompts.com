"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { z } from "zod";
import { AlertTriangle, ArrowLeft, History, RefreshCw, Shield } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  ACTION_TYPES, MODERATION_REASONS, getActionTypeLabel, getModerationReasonLabel,
  type ActionType, type ModerationReason,
} from "@/lib/moderation/action-store";
import { localizeHref } from "@/i18n/config";

const TOKEN_STORAGE_KEY = "jfp_admin_token_v1";
const actionTypeSchema = z.enum(["warning", "suspension", "indefinite_suspension", "ban"]);
const optionalText = z.string().nullable().optional();
const snapshotSchema = z.object({
  success: z.literal(true),
  userId: z.string(),
  status: z.object({
    status: z.enum(["active", "warning", "suspended", "banned"]),
    actionType: actionTypeSchema.nullable().optional(),
    reason: optionalText, endsAt: optionalText, actionId: optionalText,
  }),
  actions: z.array(z.object({
    id: z.string(), userId: z.string(), actionType: actionTypeSchema,
    reason: z.string(), details: optionalText, internalNotes: optionalText,
    startsAt: z.string(), endsAt: optionalText, createdAt: z.string(), performedBy: z.string(),
    reversedAt: optionalText, reversedBy: optionalText, reversalReason: optionalText,
  })),
  permissions: z.object({ canModerate: z.boolean() }).optional(),
}).refine(value => value.actions.every(action => action.userId === value.userId));

type Snapshot = z.infer<typeof snapshotSchema>;

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown date" : date.toLocaleString();
}

function responseError(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "Unable to load or update moderation.";
  const code = "error" in payload ? payload.error : null;
  switch (code) {
    case "unauthorized": return "Enter a valid administrator token to inspect this visitor.";
    case "forbidden": return "Your administrator role does not permit this action.";
    case "admin_token_not_configured": return "Administrator access has not been configured on this server.";
    case "invalid_visitor_id": return "Enter the exact visitor ID shown on the contribution.";
    default:
      return "message" in payload && typeof payload.message === "string"
        ? payload.message : "Unable to load or update moderation. Please try again.";
  }
}

export function UserModeration({ userId }: { userId?: string }) {
  const locale = useLocale();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [adminToken, setAdminToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [lookup, setLookup] = useState(userId ?? "");
  const [accessRevision, setAccessRevision] = useState(0);

  useEffect(() => {
    try {
      const token = window.sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? "";
      setAdminToken(token);
      setTokenInput(token);
    } catch {
      // The tab can keep using administrator access without browser storage.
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
    setAccessRevision(current => current + 1);
    try {
      if (token) window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
      else window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // Clearing access must still clear the visible private history.
    }
  }

  function findVisitor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = lookup.trim();
    if (!id || id.length > 200) return;
    router.push(localizeHref(locale, "/admin/users/" + encodeURIComponent(id) + "/moderate"));
  }

  return (
    <div className="space-y-6">
      {userId && <Link href={localizeHref(locale, "/admin/users")} className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Back to visitor lookup
      </Link>}
      <header>
        <h1 className="text-3xl font-bold text-foreground">Visitor moderation</h1>
        <p className="mt-2 text-muted-foreground">
          Inspect a community visitor, review previous decisions, and apply or lift restrictions.
        </p>
      </header>

      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-lg font-semibold">Administrator access</h2>
          <p className="text-sm text-muted-foreground">Your token authorizes access for this browser tab.</p>
          <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
            event.preventDefault();
            applyToken(tokenInput);
          }}>
            <div className="min-w-48 flex-1 space-y-2">
              <label htmlFor="moderation-admin-token" className="text-sm font-medium">Admin token</label>
              <Input id="moderation-admin-token" type="password" autoComplete="off" spellCheck={false}
                value={tokenInput} onChange={event => setTokenInput(event.target.value)}
                placeholder="Enter your administrator token" disabled={!ready} />
            </div>
            <Button type="submit" disabled={!ready || !tokenInput.trim()}>Apply token</Button>
            <Button type="button" variant="outline" disabled={!ready || (!adminToken && !tokenInput)}
              onClick={() => applyToken("")}>Clear token</Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-lg font-semibold">Find a visitor</h2>
          <p id="visitor-id-help" className="text-sm text-muted-foreground">
            Use the exact visitor ID recorded on a community contribution or moderation report.
          </p>
          <form onSubmit={findVisitor} className="flex flex-wrap items-end gap-3">
            <div className="min-w-48 flex-1 space-y-2">
              <label htmlFor="moderation-visitor-id" className="text-sm font-medium">Visitor ID</label>
              <Input id="moderation-visitor-id" aria-describedby="visitor-id-help" autoComplete="off"
                spellCheck={false} required maxLength={200} value={lookup}
                onChange={event => setLookup(event.target.value)} placeholder="Paste a visitor ID" />
            </div>
            <Button type="submit" disabled={!lookup.trim()}>Inspect visitor</Button>
          </form>
        </CardContent>
      </Card>

      {userId && ready && <ModerationSnapshot key={userId + ":" + accessRevision}
        userId={userId} authHeaders={authHeaders} />}
    </div>
  );
}

function ModerationSnapshot({ userId, authHeaders }: { userId: string; authHeaders: Record<string, string> }) {
  const [data, setData] = useState<Snapshot | null>(null);
  const [canModerate, setCanModerate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionType, setActionType] = useState<ActionType>("warning");
  const [reason, setReason] = useState<ModerationReason>("spam");
  const [durationDays, setDurationDays] = useState("7");
  const [details, setDetails] = useState("");
  const [internalNotes, setInternalNotes] = useState("");
  const [reversing, setReversing] = useState<string | null>(null);
  const [reversalReason, setReversalReason] = useState("");
  const [historyLimit, setHistoryLimit] = useState(20);
  const mutation = useRef<AbortController | null>(null);
  const apiPath = "/api/admin/moderation/users/" + encodeURIComponent(userId);

  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError(null);
      setData(null);
      setCanModerate(false);
      try {
        const response = await fetch(apiPath, {
          headers: authHeaders, cache: "no-store", signal: controller.signal,
        });
        const payload: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setError(responseError(payload));
          return;
        }
        const parsed = snapshotSchema.safeParse(payload);
        if (!parsed.success || parsed.data.userId !== userId) throw new Error("Invalid moderation response");
        setData(parsed.data);
        setCanModerate(parsed.data.permissions?.canModerate === true);
        setUncertain(false);
      } catch {
        if (!controller.signal.aborted) setError("Unable to load moderation. Refresh to try again.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [apiPath, authHeaders, revision, userId]);

  async function submit(command: Record<string, unknown>): Promise<boolean> {
    if (!canModerate || loading || busy || uncertain || mutation.current) return false;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(apiPath, {
        method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" },
        cache: "no-store", signal: controller.signal, body: JSON.stringify(command),
      });
      const payload: unknown = await response.json();
      if (controller.signal.aborted) return false;
      if (!response.ok) {
        if (response.status >= 500 || response.status === 409) {
          setUncertain(true);
          setError(responseError(payload) + " Refresh the history before submitting another decision.");
        } else {
          setError(responseError(payload));
          if (response.status === 401 || response.status === 403) {
            setData(null);
            setCanModerate(false);
          }
        }
        return false;
      }
      const parsed = snapshotSchema.safeParse(payload);
      if (!parsed.success || parsed.data.userId !== userId) throw new Error("Invalid moderation response");
      setData(parsed.data);
      setNotice(command.action === "reverse"
        ? "Action reversed. Any other active restrictions remain in effect."
        : "Moderation action saved.");
      setReversing(null);
      setReversalReason("");
      return true;
    } catch {
      if (!controller.signal.aborted) {
        setUncertain(true);
        setError("The change could not be confirmed. Refresh the history before trying again.");
      }
      return false;
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      if (mutation.current === controller) mutation.current = null;
    }
  }

  async function createAction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const saved = await submit({
      actionType, reason, details: details.trim() || null, internalNotes: internalNotes.trim() || null,
      ...(actionType === "suspension" ? { durationDays: Number(durationDays) } : {}),
    });
    if (saved) {
      setDetails("");
      setInternalNotes("");
    }
  }

  const disabled = loading || busy || uncertain || !canModerate;
  const status = data?.status;
  return (
    <section aria-label="Visitor moderation" aria-busy={loading || busy} className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">Visitor</h2>
          <p className="break-all font-mono text-sm text-muted-foreground">{userId}</p>
        </div>
        <Button variant="outline" disabled={loading || busy} onClick={() => {
          setNotice(null);
          setRevision(current => current + 1);
        }}>
          <RefreshCw className={"mr-2 size-4" + (loading ? " animate-spin" : "")} /> Refresh history
        </Button>
      </div>
      {loading && <p role="status" className="text-sm text-muted-foreground">Loading moderation history…</p>}
      {error && <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{error}</div>}
      {notice && <p role="status" className="rounded-lg border border-emerald-300 p-4 text-sm">{notice}</p>}

      {data && status && <>
        <Card>
          <CardContent className="space-y-3 p-6">
            <div className="flex items-center gap-2">
              <Shield className="size-5" />
              <h3 className="font-semibold">Current status</h3>
              <Badge variant="secondary">{status.status}</Badge>
            </div>
            <p className="text-sm">
              {status.status === "active" ? "No active restrictions. Community contributions are allowed."
                : status.status === "warning" ? "This visitor has a warning. Community contributions are allowed."
                : "Community contributions are blocked for this visitor."}
            </p>
            {status.reason && <p className="text-sm text-muted-foreground">Reason: {getModerationReasonLabel(status.reason)}</p>}
            {status.endsAt && <p className="text-sm text-muted-foreground">Scheduled end: {formatDate(status.endsAt)}</p>}
            {(status.status === "suspended" || status.status === "banned") && <p className="text-sm text-muted-foreground">
              Browsing, removing their own contributions, and contacting support remain available.
            </p>}
          </CardContent>
        </Card>

        {!canModerate && <p role="status" className="rounded-lg border p-4 text-sm text-muted-foreground">
          Your role can inspect this history. Applying or reversing restrictions requires an administrator role.
        </p>}

        {canModerate && <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><AlertTriangle className="size-5" /> Apply a moderation action</CardTitle></CardHeader>
          <CardContent>
            <form onSubmit={createAction} className="space-y-4">
              <fieldset disabled={disabled} className="space-y-4">
                <legend className="sr-only">Moderation decision</legend>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <label htmlFor="moderation-action-type" className="text-sm font-medium">Action</label>
                    <select id="moderation-action-type" value={actionType} onChange={event => setActionType(event.target.value as ActionType)}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm">
                      {ACTION_TYPES.map(action => <option key={action.value} value={action.value}>{action.label}</option>)}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <label htmlFor="moderation-reason" className="text-sm font-medium">Reason</label>
                    <select id="moderation-reason" value={reason} onChange={event => setReason(event.target.value as ModerationReason)}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm">
                      {MODERATION_REASONS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
                    </select>
                  </div>
                </div>
                {actionType === "suspension" && <div className="max-w-xs space-y-2">
                  <label htmlFor="moderation-duration" className="text-sm font-medium">Duration in days</label>
                  <Input id="moderation-duration" type="number" min={1} max={3650} step={1} required value={durationDays}
                    onChange={event => setDurationDays(event.target.value)} />
                </div>}
                <div className="space-y-2">
                  <label htmlFor="moderation-details" className="text-sm font-medium">Decision details</label>
                  <textarea id="moderation-details" rows={3} maxLength={4000} value={details}
                    onChange={event => setDetails(event.target.value)}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                    placeholder="Describe the contribution and the reason for this decision." />
                </div>
                <div className="space-y-2">
                  <label htmlFor="moderation-internal-notes" className="text-sm font-medium">Internal staff notes</label>
                  <textarea id="moderation-internal-notes" rows={3} maxLength={4000} value={internalNotes}
                    onChange={event => setInternalNotes(event.target.value)}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                    placeholder="Visible only to authorized staff." />
                </div>
                <p className="text-sm text-muted-foreground">
                  {actionType === "warning" ? "A warning records the decision and allows further contributions."
                    : actionType === "suspension" ? "This restriction expires automatically after the selected duration."
                    : "This restriction remains in effect until an administrator reverses it."}
                </p>
                <Button type="submit" variant={actionType === "ban" ? "destructive" : "default"}>
                  {busy ? "Saving…" : "Apply " + getActionTypeLabel(actionType).toLowerCase()}
                </Button>
              </fieldset>
            </form>
          </CardContent>
        </Card>}

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><History className="size-5" /> Decision history ({data.actions.length})</CardTitle></CardHeader>
          <CardContent>
            {data.actions.length === 0 ? <p className="text-sm text-muted-foreground">No moderation actions have been recorded for this visitor.</p>
              : <ol className="space-y-5">{data.actions.slice(0, historyLimit).map(action => {
                const expired = Boolean(action.endsAt && Date.parse(action.endsAt) <= Date.now());
                const actionStatus = action.reversedAt ? "Reversed" : expired ? "Expired" : "Active";
                return <li key={action.id} className="space-y-3 rounded-lg border p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="font-semibold">{getActionTypeLabel(action.actionType)}</h4>
                    <Badge variant="outline">{actionStatus}</Badge>
                  </div>
                  <p className="text-sm">{getModerationReasonLabel(action.reason)}</p>
                  <p className="text-xs text-muted-foreground">
                    {formatDate(action.createdAt)} · Applied by {action.performedBy}
                    {action.endsAt ? " · Ends " + formatDate(action.endsAt) : ""}
                  </p>
                  <p className="break-all font-mono text-xs text-muted-foreground">{action.id}</p>
                  {action.details && <p className="whitespace-pre-wrap break-words text-sm">{action.details}</p>}
                  {action.internalNotes && <div className="rounded bg-muted/50 p-3">
                    <h5 className="text-xs font-semibold">Internal staff notes</h5>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm">{action.internalNotes}</p>
                  </div>}
                  {action.reversedAt && <div className="space-y-1 text-sm text-muted-foreground">
                    <p>Reversed {formatDate(action.reversedAt)} by {action.reversedBy ?? "staff"}.</p>
                    {action.reversalReason && <p className="whitespace-pre-wrap break-words">{action.reversalReason}</p>}
                  </div>}
                  {canModerate && !action.reversedAt && !expired && (reversing === action.id
                    ? <form className="space-y-3 border-t pt-3" onSubmit={event => {
                      event.preventDefault();
                      void submit({ action: "reverse", actionId: action.id, reason: reversalReason.trim() || null });
                    }}>
                      <label htmlFor={"reversal-reason-" + action.id} className="text-sm font-medium">Reason for reversal</label>
                      <textarea id={"reversal-reason-" + action.id} rows={2} maxLength={4000} value={reversalReason}
                        disabled={disabled} onChange={event => setReversalReason(event.target.value)}
                        className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm" />
                      <p className="text-xs text-muted-foreground">This lifts only this action. Other active restrictions continue to apply.</p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="submit" disabled={disabled}>Reverse this action</Button>
                        <Button type="button" variant="outline" disabled={busy} onClick={() => setReversing(null)}>Cancel</Button>
                      </div>
                    </form>
                    : <Button variant="outline" disabled={disabled} onClick={() => {
                      setReversing(action.id);
                      setReversalReason("");
                    }}>Reverse action</Button>)}
                </li>;
              })}</ol>}
            {data.actions.length > historyLimit && <Button variant="outline" className="mt-4"
              onClick={() => setHistoryLimit(current => current + 20)}>Show more decisions</Button>}
          </CardContent>
        </Card>
      </>}
    </section>
  );
}

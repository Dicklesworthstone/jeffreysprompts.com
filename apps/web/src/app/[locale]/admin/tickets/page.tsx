"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Inbox, MessageSquare, RefreshCw, StickyNote, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import {
  SUPPORT_CATEGORIES, SUPPORT_PRIORITIES, SUPPORT_STATUSES,
  type SupportStatus,
} from "@/lib/support/tickets";
import type { SupportTicket } from "@/lib/support/ticket-store";

type TicketDetail = Omit<SupportTicket, "accessToken">;
type TicketSummary = Omit<TicketDetail, "message" | "messages" | "notes">;
type Filters = { status: string; category: string; priority: string; search: string };
interface TicketResponse {
  tickets: TicketSummary[];
  stats: Record<string, number>;
  pagination: { page: number; limit: number; total: number; totalPages: number };
  canManage: boolean;
}
interface TicketDetailResponse {
  ticket: TicketDetail;
  canManage: boolean;
}

const TOKEN_STORAGE_KEY = "jfp_admin_token_v1";
const SELECT_CLASS = "h-10 rounded-md border border-border bg-background px-3 text-sm";
const INITIAL_FILTERS: Filters = { status: "all", category: "all", priority: "all", search: "" };

function statusVariant(status: string) {
  if (status === "open") return "default";
  if (status === "resolved") return "outline";
  if (status === "closed") return "destructive";
  return "secondary";
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function responseError(payload: { error?: unknown } | null, fallback: string): string {
  switch (payload?.error) {
    case "unauthorized": return "Enter a valid administrator token above to load support tickets.";
    case "admin_token_not_configured": return "Administrator access has not been configured on this server.";
    case "forbidden": return "Your administrator role does not have permission for this action.";
    default: return typeof payload?.error === "string" ? payload.error : fallback;
  }
}

export default function AdminTicketsPage() {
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
      // Access can still be held in memory when browser storage is unavailable.
    } finally {
      setReady(true);
    }
  }, []);

  const authHeaders = useMemo<Record<string, string>>(
    (): Record<string, string> => adminToken ? { "x-jfp-admin-token": adminToken } : {},
    [adminToken]
  );

  function applyToken(value: string) {
    const token = value.trim();
    setAdminToken(token);
    setTokenInput(token);
    // Remount the inbox to clear private conversations and in-flight responses.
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
        <h1 className="text-3xl font-bold text-foreground">Support Tickets</h1>
        <p className="mt-1 text-muted-foreground">
          Read the full conversation, reply to customers, and keep internal notes.
        </p>
      </div>
      <Card>
        <CardContent className="space-y-3 p-6">
          <h2 className="text-lg font-semibold">Administrator access</h2>
          <p className="text-sm text-muted-foreground">
            Your token authorizes support access for this browser tab.
          </p>
          <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
            event.preventDefault();
            applyToken(tokenInput);
          }}>
            <div className="min-w-56 flex-1 space-y-2">
              <label htmlFor="support-admin-token" className="text-sm font-medium">Admin token</label>
              <Input id="support-admin-token" type="password" autoComplete="off" spellCheck={false}
                value={tokenInput} onChange={event => setTokenInput(event.target.value)}
                placeholder="Enter your administrator token" disabled={!ready} />
            </div>
            <Button type="submit" disabled={!ready || !tokenInput.trim()}>Apply token</Button>
            <Button type="button" variant="outline" disabled={!ready || (!adminToken && !tokenInput)}
              onClick={() => applyToken("")}>Clear token</Button>
          </form>
        </CardContent>
      </Card>
      {ready && <SupportInbox key={accessRevision} authHeaders={authHeaders} />}
    </div>
  );
}

function SupportInbox({ authHeaders }: { authHeaders: Record<string, string> }) {
  const [filters, setFilters] = useState<Filters>(INITIAL_FILTERS);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<TicketResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const draftDirty = useRef(false);

  const refresh = useCallback(() => setRevision(current => current + 1), []);
  const markDirty = useCallback((dirty: boolean) => { draftDirty.current = dirty; }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ ...filters, page: String(page), limit: "20" });
        const response = await fetch("/api/admin/tickets?" + params.toString(), {
          cache: "no-store", headers: authHeaders, signal: controller.signal,
        });
        const payload = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setError(responseError(payload, "Unable to load tickets."));
          setData(null);
          return;
        }
        if (!Array.isArray(payload.tickets) || !payload.pagination || !payload.stats) {
          throw new Error("Invalid ticket list");
        }
        setData(payload as TicketResponse);
        const lastPage = Math.max(1, Number(payload.pagination.totalPages) || 1);
        if (page > lastPage) setPage(lastPage);
      } catch {
        if (controller.signal.aborted) return;
        setData(null);
        setError("Unable to load tickets. Please try again.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [authHeaders, filters, page, revision]);

  function changeFilter(key: keyof Filters, value: string) {
    setFilters(current => ({ ...current, [key]: value }));
    setPage(1);
  }

  function openTicket(ticketNumber: string) {
    if (ticketNumber === selected) return;
    if (draftDirty.current && !window.confirm("Discard your unsaved reply, note, or status change?")) return;
    draftDirty.current = false;
    setSelected(ticketNumber);
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Matching ticket counts">
        {SUPPORT_STATUSES.map((status, index) => {
          const Icon = [Inbox, MessageSquare, CheckCircle2, XCircle][index];
          return (
            <Card key={status.value}>
              <CardContent className="flex items-center justify-between p-4">
                <div>
                  <p className="text-xs text-muted-foreground">{status.label}</p>
                  <p className="text-2xl font-semibold">{data?.stats[status.value] ?? 0}</p>
                </div>
                <Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
              </CardContent>
            </Card>
          );
        })}
      </div>
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-4">
          <div className="min-w-48 flex-1 space-y-2">
            <label htmlFor="ticket-search" className="text-sm font-medium">Search tickets</label>
            <Input id="ticket-search" type="search" maxLength={200} placeholder="Ticket, customer, email, or subject"
              value={filters.search} onChange={event => changeFilter("search", event.target.value)} />
          </div>
          {([
            ["status", "Status", SUPPORT_STATUSES],
            ["category", "Category", SUPPORT_CATEGORIES],
            ["priority", "Priority", SUPPORT_PRIORITIES],
          ] as const).map(([key, label, options]) => (
            <div key={key} className="space-y-2">
              <label htmlFor={"ticket-filter-" + key} className="block text-sm font-medium">{label}</label>
              <select id={"ticket-filter-" + key} className={SELECT_CLASS} value={filters[key]}
                onChange={event => changeFilter(key, event.target.value)}>
                <option value="all">All {key === "status" ? "statuses" : key === "category" ? "categories" : "priorities"}</option>
                {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
          ))}
          <Button variant="outline" onClick={refresh} disabled={loading}>
            <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />Refresh tickets
          </Button>
        </CardContent>
      </Card>

      <div className="grid items-start gap-6 xl:grid-cols-2">
        <Card aria-busy={loading}>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center justify-between gap-2">
              <span>Matching tickets</span>
              <Badge variant="secondary">{data?.pagination.total ?? 0} total</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {loading ? <p role="status" className="text-sm text-muted-foreground">Loading tickets...</p>
              : error ? <p role="alert" className="text-sm text-destructive">{error}</p>
              : !data?.tickets.length ? <p className="text-sm text-muted-foreground">No tickets match your filters.</p>
              : <ul className="divide-y divide-border">
                {data.tickets.map(ticket => (
                  <li key={ticket.ticketNumber}>
                    <button type="button" onClick={() => openTicket(ticket.ticketNumber)}
                      aria-pressed={selected === ticket.ticketNumber}
                      className="w-full space-y-2 rounded-md p-3 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted"
                      aria-label={"Open ticket " + ticket.ticketNumber + ": " + ticket.subject}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">{ticket.ticketNumber}</span>
                        <div className="flex gap-2">
                          <Badge variant={statusVariant(ticket.status)}>{ticket.status}</Badge>
                          <Badge variant="outline">{ticket.priority}</Badge>
                        </div>
                      </div>
                      <p className="break-words font-semibold">{ticket.subject}</p>
                      <p className="break-words text-sm">{ticket.name} · {ticket.email}</p>
                      <p className="text-xs text-muted-foreground">
                        {ticket.category} · Updated {formatDate(ticket.updatedAt)}
                      </p>
                    </button>
                  </li>
                ))}
              </ul>}
            {data && <nav className="flex items-center justify-between gap-3 border-t pt-4" aria-label="Ticket pagination">
              <Button variant="outline" size="sm" disabled={loading || page <= 1}
                onClick={() => setPage(current => current - 1)}>Previous page</Button>
              <span className="text-sm">Page {page} of {Math.max(1, data.pagination.totalPages)}</span>
              <Button variant="outline" size="sm" disabled={loading || page >= data.pagination.totalPages}
                onClick={() => setPage(current => current + 1)}>Next page</Button>
            </nav>}
          </CardContent>
        </Card>
        {selected ? <TicketConversation key={selected} ticketNumber={selected}
          authHeaders={authHeaders} onUpdated={refresh} onDirtyChange={markDirty} />
          : <Card><CardContent className="p-6 text-sm text-muted-foreground">
            Select a ticket to read its conversation and internal notes.
          </CardContent></Card>}
      </div>
    </div>
  );
}

function TicketConversation({ ticketNumber, authHeaders, onUpdated, onDirtyChange }: {
  ticketNumber: string;
  authHeaders: Record<string, string>;
  onUpdated: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { error: toastError, success: toastSuccess } = useToast();
  const [ticket, setTicket] = useState<TicketDetail | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [draft, setDraft] = useState({ reply: "", note: "", status: "" as SupportStatus | "" });
  const mounted = useRef(false);
  const loadController = useRef<AbortController | null>(null);
  const saveController = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const dirty = Boolean(draft.reply || draft.note || draft.status);
  const hasChanges = Boolean(draft.reply.trim() || draft.note.trim() || draft.status);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadController.current?.abort();
      saveController.current?.abort();
    };
  }, []);

  useEffect(() => {
    onDirtyChange(dirty);
    if (!dirty) return;
    function preventLoss(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [dirty, onDirtyChange]);

  const loadTicket = useCallback(async () => {
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetch("/api/admin/tickets?" + new URLSearchParams({ ticketNumber }), {
        cache: "no-store", headers: authHeaders, signal: controller.signal,
      });
      const payload = await response.json();
      if (!mounted.current || controller.signal.aborted) return;
      if (!response.ok) {
        setTicket(null);
        setCanManage(false);
        setLoadError(responseError(payload, "Unable to load this conversation."));
        return;
      }
      const result = payload as TicketDetailResponse;
      if (result.ticket?.ticketNumber !== ticketNumber || !Array.isArray(result.ticket.messages) ||
          !Array.isArray(result.ticket.notes)) throw new Error("Invalid ticket conversation");
      setTicket(result.ticket);
      setCanManage(result.canManage === true);
      setConflict(false);
    } catch {
      if (!mounted.current || controller.signal.aborted) return;
      setLoadError("Unable to load this conversation. Your unsaved changes are preserved.");
    } finally {
      if (mounted.current && !controller.signal.aborted) setLoading(false);
    }
  }, [authHeaders, ticketNumber]);

  useEffect(() => { void loadTicket(); }, [loadTicket]);

  async function saveTicket() {
    if (!ticket || !canManage || !hasChanges || loading || loadError || conflict || saving.current) return;
    saving.current = true;
    setBusy(true);
    const controller = new AbortController();
    saveController.current = controller;
    const update = {
      ticketNumber, expectedUpdatedAt: ticket.updatedAt,
      ...(draft.reply.trim() ? { reply: draft.reply.trim() } : {}),
      ...(draft.note.trim() ? { note: draft.note.trim() } : {}),
      ...(draft.status ? { status: draft.status } : {}),
    };
    try {
      const response = await fetch("/api/admin/tickets", {
        method: "PUT", cache: "no-store", signal: controller.signal,
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(update),
      });
      const payload = await response.json();
      if (!mounted.current || controller.signal.aborted) return;
      if (response.status === 409 && payload.code === "conflict") {
        setConflict(true);
        return;
      }
      if (!response.ok) {
        toastError(responseError(payload, "Unable to update ticket. Your draft is preserved."));
        return;
      }
      if (payload.ticket?.ticketNumber !== ticketNumber || !Array.isArray(payload.ticket.messages) ||
          !Array.isArray(payload.ticket.notes)) throw new Error("Invalid ticket update");
      setTicket(payload.ticket as TicketDetail);
      setDraft({ reply: "", note: "", status: "" });
      setConflict(false);
      toastSuccess("Ticket updated.");
      onUpdated();
    } catch {
      if (!mounted.current || controller.signal.aborted) return;
      toastError("The update could not be confirmed. Reload the conversation before sending again.");
      // An interrupted write may have succeeded; require a fresh read before retrying.
      setConflict(true);
    } finally {
      saving.current = false;
      if (mounted.current && !controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <Card aria-busy={loading || busy}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center justify-between gap-2">
          <span>{ticketNumber}</span>
          <Button size="sm" variant="outline" disabled={loading || busy} onClick={() => void loadTicket()}>
            Reload conversation
          </Button>
        </CardTitle>
        {ticket && <div className="space-y-2">
          <h2 className="break-words text-lg font-semibold">{ticket.subject}</h2>
          <p className="break-words text-sm">{ticket.name} · {ticket.email}</p>
          <div className="flex flex-wrap gap-2">
            <Badge variant={statusVariant(ticket.status)}>{ticket.status}</Badge>
            <Badge variant="outline">{ticket.priority}</Badge>
            <Badge variant="secondary">{ticket.category}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">Created {formatDate(ticket.createdAt)}</p>
        </div>}
      </CardHeader>
      <CardContent className="space-y-6">
        {loading && <p role="status" className="text-sm text-muted-foreground">Loading conversation...</p>}
        {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
        {conflict && <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          This ticket may have changed. Reload the conversation, review the latest messages, then save again.
          Your reply, note, and status draft are preserved.
        </p>}
        {ticket && <>
          <section aria-label="Conversation" className="space-y-3">
            <h3 className="font-semibold">Conversation</h3>
            {ticket.messages.map(message => (
              <article key={message.id} className="space-y-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-semibold text-foreground">
                    {message.author === "support" ? "Support" : ticket.name}
                  </span>
                  {message.internal && <Badge variant="outline">Internal only</Badge>}
                  <time dateTime={message.createdAt}>{formatDate(message.createdAt)}</time>
                </div>
                <p className="whitespace-pre-wrap break-words text-sm">{message.body}</p>
              </article>
            ))}
          </section>
          <section aria-label="Internal notes" className="space-y-3">
            <h3 className="flex items-center gap-2 font-semibold">
              <StickyNote className="h-4 w-4" aria-hidden="true" />Internal notes
            </h3>
            <p className="text-xs text-muted-foreground">Only support staff can see these notes.</p>
            {ticket.notes.length === 0 ? <p className="text-sm text-muted-foreground">No internal notes yet.</p>
              : ticket.notes.map(note => (
                <article key={note.id} className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
                  <time dateTime={note.createdAt} className="text-xs text-muted-foreground">{formatDate(note.createdAt)}</time>
                  <p className="whitespace-pre-wrap break-words text-sm">{note.body}</p>
                </article>
              ))}
          </section>
          {!canManage && <p role="status" className="text-sm text-muted-foreground">Your role has read-only access to this ticket.</p>}
          <form className="space-y-4 border-t pt-5" onSubmit={event => {
            event.preventDefault();
            void saveTicket();
          }}>
            <Textarea id="support-ticket-reply" label="Reply to customer" maxLength={2000}
              hint="Replies appear in the customer's ticket conversation."
              value={draft.reply} disabled={!canManage || busy}
              onChange={event => setDraft(current => ({ ...current, reply: event.target.value }))} />
            <Textarea id="support-ticket-note" label="Add internal note" maxLength={2000}
              value={draft.note} disabled={!canManage || busy}
              onChange={event => setDraft(current => ({ ...current, note: event.target.value }))} />
            <div className="space-y-2">
              <label htmlFor="support-ticket-status" className="block text-sm font-medium">Status after update</label>
              <select id="support-ticket-status" className={SELECT_CLASS} value={draft.status}
                disabled={!canManage || busy}
                onChange={event => setDraft(current => ({ ...current, status: event.target.value as SupportStatus | "" }))}>
                <option value="">Default (replies become Pending)</option>
                {SUPPORT_STATUSES.map(status => <option key={status.value} value={status.value}>{status.label}</option>)}
              </select>
            </div>
            <Button type="submit" disabled={!canManage || !hasChanges || busy || loading || Boolean(loadError) || conflict}>
              {busy ? "Saving..." : "Save ticket update"}
            </Button>
          </form>
        </>}
      </CardContent>
    </Card>
  );
}

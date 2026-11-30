"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import {
  getSupportCategoryLabel,
  getSupportPriorityLabel,
  isSupportCategory,
  isSupportPriority,
  isSupportStatus,
  type SupportCategory,
  type SupportPriority,
  type SupportStatus,
} from "@/lib/support/tickets";

const LOCAL_TICKETS_KEY = "jfpSupportTickets";

type LocalSupportMessage = {
  id: string;
  author: "user" | "support";
  body: string;
  createdAt: string;
};

type LocalSupportTicket = {
  ticketNumber: string;
  accessToken?: string;
  name?: string;
  email?: string;
  subject: string;
  category: SupportCategory;
  priority: SupportPriority;
  status: SupportStatus;
  createdAt: string;
  updatedAt: string;
  messages: LocalSupportMessage[];
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

// Public responses never echo the capability. Retain only the token supplied by
// the caller, and accept complete server conversations instead of inventing messages.
function readTicket(
  value: unknown,
  ticketNumber: string,
  accessToken?: string,
  previous?: LocalSupportTicket
): LocalSupportTicket | null {
  const ticket = asRecord(value);
  if (!ticket || ticket.ticketNumber !== ticketNumber || !ticketNumber) return null;
  const subject = ticket.subject ?? previous?.subject;
  const category = ticket.category ?? previous?.category;
  const priority = ticket.priority ?? previous?.priority;
  const createdAt = ticket.createdAt ?? previous?.createdAt;
  if (
    typeof subject !== "string" ||
    typeof category !== "string" || !isSupportCategory(category) ||
    typeof priority !== "string" || !isSupportPriority(priority) ||
    typeof ticket.status !== "string" || !isSupportStatus(ticket.status) ||
    !isDate(createdAt) || !isDate(ticket.updatedAt) ||
    !Array.isArray(ticket.messages)
  ) {
    return null;
  }

  const messages: LocalSupportMessage[] = [];
  for (const value of ticket.messages) {
    const message = asRecord(value);
    if (!message) return null;
    if (message.internal === true) continue;
    if (
      typeof message.id !== "string" || !message.id ||
      (message.author !== "user" && message.author !== "support") ||
      typeof message.body !== "string" || !isDate(message.createdAt)
    ) {
      return null;
    }
    messages.push({
      id: message.id,
      author: message.author,
      body: message.body,
      createdAt: message.createdAt,
    });
  }

  return {
    ticketNumber,
    accessToken,
    name: previous?.name ?? (typeof ticket.name === "string" ? ticket.name : undefined),
    email: previous?.email ?? (typeof ticket.email === "string" ? ticket.email : undefined),
    subject,
    category,
    priority,
    status: ticket.status,
    createdAt,
    updatedAt: ticket.updatedAt,
    messages,
  };
}

function parseLocalTickets(stored: string | null): LocalSupportTicket[] {
  try {
    const parsed: unknown = stored ? JSON.parse(stored) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value) => {
      const ticket = asRecord(value);
      if (typeof ticket?.ticketNumber !== "string") return [];
      const valid = readTicket(
        ticket,
        ticket.ticketNumber,
        typeof ticket.accessToken === "string" ? ticket.accessToken : undefined
      );
      return valid ? [valid] : [];
    });
  } catch {
    return [];
  }
}

function readLocalTickets(): LocalSupportTicket[] {
  if (typeof window === "undefined") return [];
  try {
    return parseLocalTickets(window.localStorage.getItem(LOCAL_TICKETS_KEY));
  } catch {
    return [];
  }
}

function sameTickets(left: LocalSupportTicket[], right: LocalSupportTicket[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeTickets(
  current: LocalSupportTicket[],
  updates: LocalSupportTicket[]
): LocalSupportTicket[] {
  const merged = new Map(current.map((ticket) => [ticket.ticketNumber, ticket]));
  for (const update of updates) {
    const previous = merged.get(update.ticketNumber);
    // The server advances updatedAt on every change. An older refresh must not
    // erase a reply or a ticket loaded while that refresh was in flight.
    const latest = previous && Date.parse(previous.updatedAt) > Date.parse(update.updatedAt)
      ? previous
      : { ...previous, ...update };
    merged.set(update.ticketNumber, {
      ...latest,
      name: latest.name ?? previous?.name,
      email: latest.email ?? previous?.email,
      accessToken: update.accessToken || previous?.accessToken,
    });
  }
  return [...merged.values()];
}

function responseError(payload: unknown, fallback: string): string {
  const message = asRecord(payload)?.error;
  return typeof message === "string" ? message : fallback;
}

function formatDate(value: string) {
  return new Date(value).toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function SupportTicketsPage() {
  const { success, error } = useToast();
  const [tickets, setTickets] = useState<LocalSupportTicket[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [sendingTicket, setSendingTicket] = useState<string | null>(null);
  const [lookupNumber, setLookupNumber] = useState("");
  const [lookupToken, setLookupToken] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [storageWarning, setStorageWarning] = useState(false);
  const [uncertainReplies, setUncertainReplies] = useState<Record<string, boolean>>({});
  const uncertainReplyVersions = useRef(new Map<string, number>());
  const nextUncertaintyVersion = useRef(0);
  const shouldPersist = useRef(false);
  const replyInFlight = useRef(false);
  const lookupInFlight = useRef(false);
  const refreshInFlight = useRef(false);

  useEffect(() => {
    setTickets(readLocalTickets());
    const syncStoredTickets = (event: StorageEvent) => {
      if (
        event.key !== LOCAL_TICKETS_KEY || !event.newValue ||
        (event.storageArea && event.storageArea !== window.localStorage)
      ) return;
      const updates = parseLocalTickets(event.newValue);
      if (updates.length === 0) return;
      shouldPersist.current = true;
      setTickets((current) => {
        const merged = mergeTickets(current, updates);
        return sameTickets(current, merged) ? current : merged;
      });
    };
    window.addEventListener("storage", syncStoredTickets);
    return () => window.removeEventListener("storage", syncStoredTickets);
  }, []);

  // Keep persistence outside state updaters: React may replay those updaters.
  // Do not overwrite existing storage merely by opening the page.
  useEffect(() => {
    if (!shouldPersist.current) return;
    try {
      // Another tab may have just received a new ticket and its only capability.
      // Merge that latest saved data before publishing this tab's conversation.
      const stored = window.localStorage.getItem(LOCAL_TICKETS_KEY);
      const merged = mergeTickets(parseLocalTickets(stored), tickets);
      const serialized = JSON.stringify(merged);
      if (serialized !== stored) window.localStorage.setItem(LOCAL_TICKETS_KEY, serialized);
      setStorageWarning(false);
      setTickets((current) => {
        const latest = mergeTickets(current, merged);
        return sameTickets(current, latest) ? current : latest;
      });
    } catch {
      setStorageWarning(true);
    }
  }, [tickets]);

  const sortedTickets = useMemo(
    () => [...tickets].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [tickets]
  );

  const updateTickets = useCallback((updates: LocalSupportTicket[]) => {
    if (updates.length === 0) return;
    shouldPersist.current = true;
    setTickets((current) => mergeTickets(current, updates));
  }, []);

  const markReplyUncertain = useCallback((ticketNumber: string) => {
    uncertainReplyVersions.current.set(ticketNumber, ++nextUncertaintyVersion.current);
    setUncertainReplies((current) => ({ ...current, [ticketNumber]: true }));
  }, []);

  const reconcileReply = useCallback((ticketNumber: string, readVersion: number | undefined) => {
    // A read started before an ambiguous write cannot prove whether it was saved.
    if (readVersion === undefined || uncertainReplyVersions.current.get(ticketNumber) !== readVersion) return;
    uncertainReplyVersions.current.delete(ticketNumber);
    setUncertainReplies((current) => ({ ...current, [ticketNumber]: false }));
  }, []);

  const handleReply = useCallback(async (ticketNumber: string) => {
    if (replyInFlight.current || uncertainReplyVersions.current.has(ticketNumber)) return;
    const draft = replyDrafts[ticketNumber] ?? "";
    const ticket = tickets.find((item) => item.ticketNumber === ticketNumber);
    if (!ticket || !draft.trim() || ticket.status === "closed") return;
    if (!ticket.accessToken) {
      error("Look up this ticket with its access token before replying.");
      return;
    }

    replyInFlight.current = true;
    setSendingTicket(ticketNumber);
    try {
      const response = await fetch("/api/support/tickets", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticketNumber,
          ticketToken: ticket.accessToken,
          message: draft,
        }),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        // A service error can arrive after a write was accepted. Do not invite
        // another write until a subsequent read has reconciled the conversation.
        if (!Number.isFinite(response.status) || response.status >= 500) {
          markReplyUncertain(ticketNumber);
        }
        error(responseError(payload, "Unable to send reply."));
        return;
      }

      const updated = readTicket(asRecord(payload)?.ticket, ticketNumber, ticket.accessToken, ticket);
      if (!updated) {
        markReplyUncertain(ticketNumber);
        error("Your reply could not be confirmed. Refresh this ticket before trying again.");
        return;
      }
      updateTickets([updated]);
      setReplyDrafts((current) => (
        current[ticketNumber] === draft ? { ...current, [ticketNumber]: "" } : current
      ));
      success("Reply sent.");
    } catch {
      markReplyUncertain(ticketNumber);
      error("Your reply may have been saved. Refresh the conversation before trying again.");
    } finally {
      replyInFlight.current = false;
      setSendingTicket(null);
    }
  }, [error, markReplyUncertain, replyDrafts, success, tickets, updateTickets]);

  const handleLookup = useCallback(async () => {
    if (lookupInFlight.current) return;
    const ticketNumber = lookupNumber.trim().toUpperCase();
    const accessToken = lookupToken.trim();
    if (!ticketNumber || !accessToken) {
      error("Enter both ticket number and ticket token.");
      return;
    }

    lookupInFlight.current = true;
    const readVersion = uncertainReplyVersions.current.get(ticketNumber);
    setLookingUp(true);
    try {
      const params = new URLSearchParams({ ticketNumber, ticketToken: accessToken });
      const response = await fetch("/api/support/tickets?" + params.toString(), { cache: "no-store" });
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        error(responseError(payload, "Ticket not found."));
        return;
      }
      const ticket = readTicket(asRecord(payload)?.ticket, ticketNumber, accessToken);
      if (!ticket) {
        error("Unable to read this ticket. Please try again.");
        return;
      }

      updateTickets([ticket]);
      reconcileReply(ticketNumber, readVersion);
      setExpanded(ticket.ticketNumber);
      success("Ticket loaded.");
    } catch {
      error("Unable to load ticket.");
    } finally {
      lookupInFlight.current = false;
      setLookingUp(false);
    }
  }, [error, lookupNumber, lookupToken, reconcileReply, success, updateTickets]);

  const refreshTickets = useCallback(async () => {
    const refreshable = tickets.filter((ticket) => ticket.accessToken);
    if (refreshInFlight.current || refreshable.length === 0) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      const results = await Promise.allSettled(refreshable.map(async (ticket) => {
        const readVersion = uncertainReplyVersions.current.get(ticket.ticketNumber);
        const params = new URLSearchParams({
          ticketNumber: ticket.ticketNumber,
          ticketToken: ticket.accessToken!,
        });
        const response = await fetch("/api/support/tickets?" + params.toString(), { cache: "no-store" });
        const payload: unknown = await response.json().catch(() => null);
        if (!response.ok) throw new Error(responseError(payload, "Unable to refresh ticket."));
        const updated = readTicket(asRecord(payload)?.ticket, ticket.ticketNumber, ticket.accessToken);
        if (!updated) throw new Error("Invalid ticket response.");
        return { ticket: updated, readVersion };
      }));
      const updates = results.flatMap((result) => result.status === "fulfilled" ? [result.value.ticket] : []);
      updateTickets(updates);
      for (const result of results) {
        if (result.status === "fulfilled") {
          reconcileReply(result.value.ticket.ticketNumber, result.value.readVersion);
        }
      }
      if (updates.length !== refreshable.length) {
        error("Some tickets could not be refreshed. Their saved conversations are still available.");
      } else {
        success("Tickets refreshed.");
      }
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  }, [error, reconcileReply, success, tickets, updateTickets]);

  return (
    <div className="min-h-screen bg-neutral-50 dark:bg-neutral-950">
      <div className="border-b border-border/60 bg-white dark:bg-neutral-900">
        <div className="container-wide py-10">
          <h1 className="text-3xl font-semibold text-neutral-900 dark:text-white">My Tickets</h1>
          <p className="mt-2 text-neutral-600 dark:text-neutral-400 max-w-2xl">
            View saved support requests or look up a ticket from another device. Need a new request?{" "}
            <Link href="/contact" className="font-medium text-foreground hover:underline">
              Contact support
            </Link>.
          </p>
        </div>
      </div>

      <div className="container-wide py-10 space-y-6">
        {storageWarning && (
          <p role="status" className="rounded-xl border border-border/60 p-4 text-sm">
            Your ticket is available here, but this browser could not save it.
            Keep its ticket number and access token to reopen it later.
          </p>
        )}
        <Card>
          <CardHeader>
            <CardTitle>Look up a ticket</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="lookup-ticket">Ticket number</Label>
                <Input
                  id="lookup-ticket"
                  value={lookupNumber}
                  onChange={(event) => setLookupNumber(event.target.value)}
                  placeholder="SUP-20260112-A1B2C3D4E5F6"
                />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="lookup-token">Ticket access token</Label>
                <Input
                  id="lookup-token"
                  value={lookupToken}
                  onChange={(event) => setLookupToken(event.target.value)}
                  placeholder="Paste the access token from your ticket confirmation"
                />
              </div>
            </div>
            <Button onClick={handleLookup} disabled={lookingUp}>
              {lookingUp ? "Finding ticket..." : "Find ticket"}
            </Button>

          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center justify-between gap-3">
              <span>Your recent tickets</span>
              {sortedTickets.length > 0 && (
                <Button size="sm" variant="outline" onClick={refreshTickets} disabled={refreshing || !tickets.some((ticket) => ticket.accessToken)}>
                  {refreshing ? "Refreshing..." : "Refresh status"}
                </Button>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {sortedTickets.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/60 p-6 text-center text-sm text-muted-foreground">
                No tickets yet. Submit a request and it will show up here.
              </div>
            ) : (
              <div className="space-y-4">
                {sortedTickets.map((ticket) => (
                  <div key={ticket.ticketNumber} className="rounded-xl border border-border/60 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-xs text-muted-foreground">{ticket.ticketNumber}</p>
                        {ticket.accessToken && (
                          <p className="text-xs text-muted-foreground font-mono break-all">
                            Token: {ticket.accessToken}
                          </p>
                        )}
                        <h3 className="text-lg font-semibold text-foreground">{ticket.subject}</h3>
                        <p className="text-xs text-muted-foreground">
                          Last updated {formatDate(ticket.updatedAt)}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">{ticket.status}</Badge>
                        <Badge variant="outline">{getSupportCategoryLabel(ticket.category)}</Badge>
                        <Badge variant="outline">{getSupportPriorityLabel(ticket.priority)}</Badge>
                      </div>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-3">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setExpanded(expanded === ticket.ticketNumber ? null : ticket.ticketNumber)}
                      >
                        {expanded === ticket.ticketNumber ? "Hide details" : "View details"}
                      </Button>
                      {ticket.status !== "closed" && ticket.accessToken && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setExpanded(ticket.ticketNumber)}
                        >
                          Reply
                        </Button>
                      )}
                    </div>

                    {expanded === ticket.ticketNumber && (
                      <div className="mt-4 space-y-4">
                        {uncertainReplies[ticket.ticketNumber] && (
                          <p role="status" className="rounded-lg border border-border/60 p-3 text-sm">
                            We could not confirm whether your reply was saved. Refresh this ticket
                            before sending again, and check the conversation to avoid repeating a delivered reply.
                            Your draft is still here.
                          </p>
                        )}
                        {!ticket.accessToken && (
                          <p className="text-sm text-muted-foreground">
                            Look up this ticket with its access token above to refresh the conversation or reply.
                          </p>
                        )}
                        <div className="space-y-3">
                          {ticket.messages.map((msg) => (
                            <div
                              key={msg.id}
                              className={`rounded-lg border border-border/60 p-3 text-sm ${
                                msg.author === "support"
                                  ? "bg-indigo-50/70 text-indigo-900 dark:bg-indigo-900/20 dark:text-indigo-100"
                                  : "bg-muted/40"
                              }`}
                            >
                              <div className="flex items-center justify-between text-xs text-muted-foreground">
                                <span>{msg.author === "support" ? "Support" : "You"}</span>
                                <span>{formatDate(msg.createdAt)}</span>
                              </div>
                              <p className="mt-2 whitespace-pre-wrap break-words text-foreground">{msg.body}</p>
                            </div>
                          ))}
                        </div>

                        {ticket.status !== "closed" && ticket.accessToken && (
                          <div className="space-y-3">
                            <Label htmlFor={`reply-${ticket.ticketNumber}`}>Add a reply</Label>
                            <Textarea
                              id={`reply-${ticket.ticketNumber}`}
                              value={replyDrafts[ticket.ticketNumber] ?? ""}
                              onChange={(event) => {
                                const value = event.target.value;
                                setReplyDrafts((current) => ({ ...current, [ticket.ticketNumber]: value }));
                              }}
                              rows={4}
                              maxLength={2000}
                              placeholder="Share any updates or questions."
                            />
                            <Button
                              size="sm"
                              onClick={() => handleReply(ticket.ticketNumber)}
                              disabled={sendingTicket !== null || uncertainReplies[ticket.ticketNumber] || !(replyDrafts[ticket.ticketNumber] ?? "").trim()}
                            >
                              {sendingTicket === ticket.ticketNumber ? "Sending..." : "Send reply"}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

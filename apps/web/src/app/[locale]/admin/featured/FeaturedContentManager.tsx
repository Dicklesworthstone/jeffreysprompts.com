"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Calendar, ExternalLink, Pencil, Plus, RefreshCw, Star, Trash2 } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  FEATURE_TYPES, RESOURCE_TYPES, getFeatureTypeLabel, getResourceTypeLabel,
  type FeaturedContent, type FeatureType, type ResourceType,
} from "@/lib/featured/featured-store";

const TOKEN_KEY = "jfp_admin_token_v1";
const SELECT_CLASS = "h-10 w-full rounded-md border border-border bg-background px-3 text-sm";
type Stats = { total: number; active: number; byType: Record<FeatureType, number> };
type Listing = {
  data: FeaturedContent[];
  stats: Stats;
  meta: { count: number; limit: number; page: number; total: number; totalPages: number };
};
type Draft = {
  resourceType: ResourceType; resourceId: string; featureType: FeatureType;
  headline: string; description: string; startAt: string; endAt: string;
};
const EMPTY_DRAFT: Draft = {
  resourceType: "prompt", resourceId: "", featureType: "staff_pick",
  headline: "", description: "", startAt: "", endAt: "",
};

function errorMessage(payload: { error?: string; message?: string } | null, fallback: string) {
  switch (payload?.error) {
    case "unauthorized": return "Enter a valid administrator token to manage featured content.";
    case "admin_token_not_configured": return "Administrator access has not been configured on this server.";
    case "forbidden": return "Your administrator role does not have permission for this action.";
    case "storage_unavailable": return "Featured content is temporarily unavailable. Your changes have not been confirmed. Please retry.";
    default: return payload?.message ?? fallback;
  }
}

function resourceHref(item: FeaturedContent): string | null {
  const id = encodeURIComponent(item.resourceId);
  switch (item.resourceType) {
    case "prompt": return "/prompts/" + id;
    case "bundle": return "/bundles/" + id;
    case "workflow": return "/workflows/" + id;
    case "profile": return "/user/" + id;
    default: return null;
  }
}

function scheduleLabel(item: FeaturedContent) {
  if (!item.isActive) return "Removed";
  if (item.endAt && Date.parse(item.endAt) <= Date.now()) return "Expired";
  if (Date.parse(item.startAt) > Date.now()) return "Scheduled";
  return "Live";
}

function localDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function dateLabel(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export default function FeaturedContentManager() {
  const [ready, setReady] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [token, setToken] = useState("");
  const [accessRevision, setAccessRevision] = useState(0);

  useEffect(() => {
    try {
      const saved = window.sessionStorage.getItem(TOKEN_KEY) ?? "";
      setTokenInput(saved);
      setToken(saved);
    } catch {
      // Access remains usable for this tab when browser storage is unavailable.
    } finally {
      setReady(true);
    }
  }, []);

  const headers = useMemo<Record<string, string>>(
    (): Record<string, string> => token ? { "x-jfp-admin-token": token } : {}, [token]
  );

  function applyToken(value: string) {
    const next = value.trim();
    setToken(next);
    setTokenInput(next);
    setAccessRevision(current => current + 1);
    try {
      if (next) window.sessionStorage.setItem(TOKEN_KEY, next);
      else window.sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      // Do not require storage access to manage featured content.
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-foreground">Featured Content</h1>
        <p className="mt-1 text-muted-foreground">Publish and schedule staff picks, featured items, and spotlights.</p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Administrator access</CardTitle>
          <CardDescription>Your token authorizes changes for this browser tab.</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
            event.preventDefault();
            applyToken(tokenInput);
          }}>
            <div className="min-w-56 flex-1 space-y-2">
              <label htmlFor="featured-admin-token" className="text-sm font-medium">Admin token</label>
              <Input id="featured-admin-token" type="password" autoComplete="off" spellCheck={false}
                value={tokenInput} onChange={event => setTokenInput(event.target.value)} disabled={!ready} />
            </div>
            <Button type="submit" disabled={!ready || !tokenInput.trim()}>Apply token</Button>
            <Button type="button" variant="outline" disabled={!ready || (!token && !tokenInput)}
              onClick={() => applyToken("")}>Clear token</Button>
          </form>
        </CardContent>
      </Card>
      {ready && <FeaturedCatalog key={accessRevision} headers={headers} />}
    </div>
  );
}

function FeaturedCatalog({ headers }: { headers: Record<string, string> }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [featureType, setFeatureType] = useState<FeatureType | "all">("all");
  const [includeInactive, setIncludeInactive] = useState(true);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<FeaturedContent | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const mutation = useRef<AbortController | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const busy = loading || saving;

  useEffect(() => () => { mutation.current?.abort(); }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setLoadError(null);
      try {
        const params = new URLSearchParams({
          type: featureType, includeInactive: String(includeInactive), page: String(page), limit: "20",
        });
        const response = await fetch("/api/admin/featured?" + params.toString(), {
          headers, cache: "no-store", signal: controller.signal,
        });
        const payload = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!response.ok || !payload?.success) {
          setLoadError(errorMessage(payload, "Unable to load featured content."));
          setListing(null);
          return;
        }
        if (!Array.isArray(payload.data) || !payload.stats || !payload.meta) throw new Error("Invalid listing");
        setListing(payload as Listing);
        if (page > Math.max(1, payload.meta.totalPages)) setPage(Math.max(1, payload.meta.totalPages));
      } catch {
        if (controller.signal.aborted) return;
        setListing(null);
        setLoadError("Unable to load featured content. Check your connection and retry.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [headers, featureType, includeInactive, page, revision]);

  const refresh = useCallback(() => setRevision(current => current + 1), []);
  function updateDraft<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }

  async function mutate(method: string, body?: object, id?: string): Promise<boolean> {
    if (mutation.current) return false;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true);
    setActionError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/admin/featured" + (id ? "?id=" + encodeURIComponent(id) : ""), {
        method, headers: { ...headers, "Content-Type": "application/json" }, cache: "no-store",
        ...(body ? { body: JSON.stringify(body) } : {}), signal: controller.signal,
      });
      const payload = await response.json().catch(() => null);
      if (controller.signal.aborted) return false;
      if (!response.ok || !payload?.success) {
        setActionError(errorMessage(payload, "The change could not be saved. Your draft is still here."));
        return false;
      }
      refresh();
      return true;
    } catch {
      if (!controller.signal.aborted) {
        setActionError("The change could not be confirmed. Refresh before retrying; your draft is still here.");
      }
      return false;
    } finally {
      if (!controller.signal.aborted) setSaving(false);
      mutation.current = null;
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !listing) return;
    const startAt = editing ? Date.parse(editing.startAt)
      : draft.startAt ? new Date(draft.startAt).getTime() : Date.now();
    const endAt = editing?.endAt && draft.endAt === localDateTime(editing.endAt)
      ? Date.parse(editing.endAt) : draft.endAt ? new Date(draft.endAt).getTime() : null;
    if (!Number.isFinite(startAt) || (endAt !== null && (!Number.isFinite(endAt) || endAt <= startAt))) {
      setActionError("Choose an end time after the start time.");
      return;
    }
    const common = {
      headline: draft.headline.trim() || null, description: draft.description.trim() || null,
      endAt: endAt === null ? null : new Date(endAt).toISOString(),
    };
    const saved = await mutate(editing ? "PATCH" : "POST", editing ? {
      id: editing.id, ...common,
    } : {
      resourceType: draft.resourceType, resourceId: draft.resourceId.trim(),
      featureType: draft.featureType, startAt: new Date(startAt).toISOString(), ...common,
    });
    if (saved) {
      setDraft(EMPTY_DRAFT);
      setEditing(null);
      setNotice(editing ? "Featured content updated." : "Featured content added.");
    }
  }

  function edit(item: FeaturedContent) {
    setEditing(item);
    setDraft({
      resourceType: item.resourceType, resourceId: item.resourceId, featureType: item.featureType,
      headline: item.headline ?? "", description: item.description ?? "",
      startAt: localDateTime(item.startAt), endAt: localDateTime(item.endAt),
    });
    setActionError(null);
    setNotice(null);
    formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }

  return (
    <div className="space-y-6">
      {loadError && <div role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm">
        {loadError}
        <Button type="button" variant="outline" size="sm" className="ml-3" onClick={refresh}>Retry</Button>
      </div>}
      {actionError && <p role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm">{actionError}</p>}
      {notice && <p role="status" className="rounded-lg border border-emerald-500/40 p-4 text-sm">{notice}</p>}
      {listing && <div className="grid gap-3 sm:grid-cols-4" aria-label="Featured content totals">
        {[
          ["Live now", listing.stats.active],
          ["Staff picks", listing.stats.byType.staff_pick],
          ["Featured", listing.stats.byType.featured],
          ["Spotlights", listing.stats.byType.spotlight],
        ].map(([label, count]) => <Card key={label}>
          <CardContent className="p-4"><p className="text-sm text-muted-foreground">{label}</p>
            <p className="text-2xl font-semibold">{count}</p></CardContent>
        </Card>)}
      </div>}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Star className="h-5 w-5" />Content schedule</CardTitle>
          <CardDescription>Change order within a feature type. Scheduled items appear automatically at their start time.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-48 space-y-2">
              <label htmlFor="featured-filter" className="text-sm font-medium">Filter by feature type</label>
              <select id="featured-filter" className={SELECT_CLASS} value={featureType} disabled={saving}
                onChange={event => { setFeatureType(event.target.value as FeatureType | "all"); setPage(1); }}>
                <option value="all">All feature types</option>
                {FEATURE_TYPES.map(type => <option key={type.value} value={type.value}>{type.label}</option>)}
              </select>
            </div>
            <label className="flex items-center gap-2 py-2 text-sm">
              <input type="checkbox" checked={includeInactive} disabled={saving}
                onChange={event => { setIncludeInactive(event.target.checked); setPage(1); }} />
              Include scheduled, expired, and removed
            </label>
            <Button type="button" variant="outline" disabled={busy} onClick={refresh}>
              <RefreshCw className="mr-2 h-4 w-4" />Refresh
            </Button>
          </div>
          {loading && <p role="status" className="text-sm text-muted-foreground">Loading featured content…</p>}
          {!loading && listing?.data.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">
            No featured content matches these filters. Add an item below.
          </p>}
          {!loading && listing && <div className="space-y-3">
            {listing.data.map(item => {
              const label = item.headline || item.resourceTitle || item.resourceId;
              const href = resourceHref(item);
              const state = scheduleLabel(item);
              return <article key={item.id} aria-label={label}
                className="flex flex-col gap-3 rounded-lg border border-border p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold">{label}</h3>
                    <Badge variant={state === "Live" ? "default" : "secondary"}>{state}</Badge>
                    <Badge variant="outline">{getFeatureTypeLabel(item.featureType)}</Badge>
                  </div>
                  <p className="text-sm text-muted-foreground">{getResourceTypeLabel(item.resourceType)} · {item.resourceId}</p>
                  {item.description && <p className="text-sm">{item.description}</p>}
                  <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                    <Calendar className="h-3 w-3" />{dateLabel(item.startAt)}
                    {item.endAt ? " – " + dateLabel(item.endAt) : " · No end date"}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {href && <Button variant="outline" size="sm" asChild><Link href={href}>
                    <ExternalLink className="mr-1 h-4 w-4" />View
                  </Link></Button>}
                  {item.isActive && <>
                    {featureType !== "all" && state === "Live" && <>
                      <Button variant="outline" size="sm" disabled={busy} aria-label={"Move " + label + " up"}
                        onClick={async () => { if (await mutate("PATCH", { action: "move", id: item.id, direction: "up" })) setNotice("Order updated."); }}>
                        <ArrowUp className="h-4 w-4" />
                      </Button>
                      <Button variant="outline" size="sm" disabled={busy} aria-label={"Move " + label + " down"}
                        onClick={async () => { if (await mutate("PATCH", { action: "move", id: item.id, direction: "down" })) setNotice("Order updated."); }}>
                        <ArrowDown className="h-4 w-4" />
                      </Button>
                    </>}
                    <Button variant="outline" size="sm" disabled={busy} aria-label={"Edit " + label} onClick={() => edit(item)}>
                      <Pencil className="mr-1 h-4 w-4" />Edit
                    </Button>
                    <Button variant="outline" size="sm" disabled={busy} aria-label={"Remove " + label}
                      onClick={async () => {
                        if (await mutate("DELETE", undefined, item.id)) {
                          if (editing?.id === item.id) { setEditing(null); setDraft(EMPTY_DRAFT); }
                          setNotice("Featured content removed.");
                        }
                      }}><Trash2 className="mr-1 h-4 w-4" />Remove</Button>
                  </>}
                </div>
              </article>;
            })}
          </div>}
          {listing && listing.meta.totalPages > 1 && <nav aria-label="Featured content pages" className="flex items-center justify-between gap-3">
            <Button variant="outline" disabled={busy || page <= 1} onClick={() => setPage(current => current - 1)}>Previous</Button>
            <span className="text-sm">Page {page} of {listing.meta.totalPages} · {listing.meta.total} items</span>
            <Button variant="outline" disabled={busy || page >= listing.meta.totalPages} onClick={() => setPage(current => current + 1)}>Next</Button>
          </nav>}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Plus className="h-5 w-5" />{editing ? "Edit featured content" : "Add featured content"}</CardTitle>
          <CardDescription>Schedule times use your local timezone. Leave the start time blank to publish immediately.</CardDescription>
        </CardHeader>
        <CardContent>
          <form ref={formRef} onSubmit={submit} className="space-y-4" aria-label={editing ? "Edit featured content" : "Add featured content"}>
            <fieldset disabled={busy || !listing} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2"><label htmlFor="feature-type" className="text-sm font-medium">Feature type</label>
                  <select id="feature-type" className={SELECT_CLASS} value={draft.featureType} disabled={Boolean(editing)}
                    onChange={event => updateDraft("featureType", event.target.value as FeatureType)}>
                    {FEATURE_TYPES.map(type => <option key={type.value} value={type.value}>{type.label}</option>)}
                  </select></div>
                <div className="space-y-2"><label htmlFor="resource-type" className="text-sm font-medium">Resource type</label>
                  <select id="resource-type" className={SELECT_CLASS} value={draft.resourceType} disabled={Boolean(editing)}
                    onChange={event => updateDraft("resourceType", event.target.value as ResourceType)}>
                    {RESOURCE_TYPES.map(type => <option key={type.value} value={type.value}>{type.label}</option>)}
                  </select></div>
              </div>
              <div className="space-y-2"><label htmlFor="resource-id" className="text-sm font-medium">Resource ID</label>
                <Input id="resource-id" required maxLength={200} value={draft.resourceId} disabled={Boolean(editing)}
                  onChange={event => updateDraft("resourceId", event.target.value)} placeholder="e.g. idea-wizard" /></div>
              <div className="space-y-2"><label htmlFor="feature-headline" className="text-sm font-medium">Headline (optional)</label>
                <Input id="feature-headline" maxLength={280} value={draft.headline}
                  onChange={event => updateDraft("headline", event.target.value)} /></div>
              <div className="space-y-2"><label htmlFor="feature-description" className="text-sm font-medium">Description (optional)</label>
                <Textarea id="feature-description" maxLength={2000} value={draft.description}
                  onChange={event => updateDraft("description", event.target.value)} /></div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2"><label htmlFor="feature-start" className="text-sm font-medium">Start time (optional)</label>
                  <Input id="feature-start" type="datetime-local" value={draft.startAt} disabled={Boolean(editing)}
                    onChange={event => updateDraft("startAt", event.target.value)} /></div>
                <div className="space-y-2"><label htmlFor="feature-end" className="text-sm font-medium">End time (optional)</label>
                  <Input id="feature-end" type="datetime-local" value={draft.endAt}
                    onChange={event => updateDraft("endAt", event.target.value)} /></div>
              </div>
              <div className="flex justify-end gap-2">
                {editing && <Button type="button" variant="outline" onClick={() => { setEditing(null); setDraft(EMPTY_DRAFT); }}>Cancel edit</Button>}
                <Button type="submit" loading={saving}>{editing ? "Save changes" : "Add featured content"}</Button>
              </div>
            </fieldset>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

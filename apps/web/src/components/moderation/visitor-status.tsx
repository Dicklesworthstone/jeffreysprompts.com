"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import { z } from "zod";
import { AlertTriangle, Ban, Clock, Home, Mail, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { getModerationReasonLabel } from "@/lib/moderation/action-store";
import { localizeHref } from "@/i18n/config";

const statusSchema = z.object({
  allowed: z.boolean(),
  status: z.object({
    status: z.enum(["active", "warning", "suspended", "banned"]),
    actionType: z.enum(["warning", "suspension", "indefinite_suspension", "ban"]).nullable().optional(),
    reason: z.string().nullable().optional(),
    endsAt: z.iso.datetime().nullable().optional(),
    actionId: z.string().nullable().optional(),
  }),
}).refine(value => value.allowed === (value.status.status === "active" || value.status.status === "warning"));

type VisitorStatusData = z.infer<typeof statusSchema>;

export function VisitorStatus() {
  const locale = useLocale();
  const [data, setData] = useState<VisitorStatusData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError(null);
      setData(null);
      try {
        const response = await fetch("/api/moderation/status", {
          cache: "no-store", signal: controller.signal,
        });
        const payload: unknown = await response.json();
        if (controller.signal.aborted) return;
        const parsed = statusSchema.safeParse(payload);
        if (!response.ok || !parsed.success) throw new Error("Status unavailable");
        setData(parsed.data);
      } catch {
        if (!controller.signal.aborted) setError("We could not check your community status. Please refresh or contact support.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [revision]);

  const href = (path: string) => localizeHref(locale, path);
  const status = data?.status;
  const restricted = data?.allowed === false;
  const isBanned = status?.status === "banned";
  const warning = status?.status === "warning";
  const Icon = isBanned ? Ban : restricted ? Clock : warning ? AlertTriangle : ShieldCheck;
  const appealHref = status?.actionId
    ? href("/appeals/new?actionId=" + encodeURIComponent(status.actionId))
    : href("/contact?subject=moderation-review");

  return (
    <div className="flex min-h-[70vh] items-center justify-center px-4 py-12">
      <Card className="w-full max-w-xl">
        <CardContent className="space-y-6 p-6 sm:p-8" aria-busy={loading}>
          <div className="space-y-3 text-center">
            {!loading && data && <Icon className="mx-auto size-12 text-primary" />}
            <h1 className="text-2xl font-bold">
              {loading ? "Checking your community status…" : error ? "Community status unavailable"
                : isBanned ? "Community contributions banned"
                : restricted ? "Community contributions suspended"
                : warning ? "Community warning" : "Community contributions available"}
            </h1>
            {loading && <p role="status" className="text-sm text-muted-foreground">Checking the visitor identity used by this browser.</p>}
          </div>

          {error && <p role="alert" className="rounded-lg border border-amber-300 p-4 text-sm">{error}</p>}

          {status && <div className="space-y-4">
            <p className="text-muted-foreground">
              {restricted ? "Your community contributions are currently restricted."
                : warning ? "You have received a warning. You can continue contributing; please review the community guidelines."
                : "There is no active restriction for this browser's visitor identity."}
            </p>
            {status.reason && <div className="rounded-lg bg-muted/50 p-4">
              <h2 className="text-sm font-semibold">Reason</h2>
              <p className="mt-1 text-sm text-muted-foreground">{getModerationReasonLabel(status.reason)}</p>
            </div>}
            {restricted && <div className="space-y-3 text-sm text-muted-foreground">
              <p>{status.endsAt
                ? "This suspension is scheduled to end on " + new Date(status.endsAt).toLocaleString(locale) + ". Refresh this page to check your current status."
                : "This restriction remains in effect until it is reviewed and reversed by an administrator."}</p>
              <p>You can continue browsing prompts, remove your own reviews or votes, revoke your own shared links, and contact support.</p>
              <p>If you believe this decision was a mistake, request a review below.</p>
            </div>}
            {status.actionId && <p className="break-all text-xs text-muted-foreground">Decision reference: {status.actionId}</p>}
          </div>}

          <div className="flex flex-col gap-3">
            {restricted && <Button asChild>
              <Link href={appealHref}><Mail className="mr-2 size-4" /> Request a review</Link>
            </Button>}
            <Button type="button" variant="outline" disabled={loading} onClick={() => setRevision(current => current + 1)}>
              <RefreshCw className={"mr-2 size-4" + (loading ? " animate-spin" : "")} /> Refresh status
            </Button>
            <Button variant="outline" asChild><Link href={href("/guidelines")}>Review community guidelines</Link></Button>
            <Button variant="ghost" asChild><Link href={href("/")}><Home className="mr-2 size-4" /> Browse prompts</Link></Button>
          </div>
          <p className="text-center text-sm text-muted-foreground">
            Need help? <Link href={href("/contact")} className="text-primary underline underline-offset-4">Contact support</Link>.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

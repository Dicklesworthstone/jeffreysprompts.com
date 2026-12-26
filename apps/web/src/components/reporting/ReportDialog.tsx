"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { Flag, ShieldAlert } from "lucide-react";
import type { ButtonProps } from "@/components/ui/button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from "@/components/ui/dialog";
import { BottomSheet } from "@/components/ui/bottom-sheet";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/components/ui/toast";
import { useIsSmallScreen } from "@/hooks/useIsMobile";
import { siteHasStorage } from "@/lib/redis-command";
import { SUPPORT_EMAIL } from "@/lib/support/tickets";
import { cn } from "@/lib/utils";

import type { ReportContentType } from "@/lib/reporting/report-store";

const REPORT_REASONS = [
  { value: "spam", label: "Spam or misleading content" },
  { value: "offensive", label: "Inappropriate or offensive" },
  { value: "copyright", label: "Copyright violation" },
  { value: "harmful", label: "Contains harmful content" },
  { value: "other", label: "Other" },
];

const MAX_DETAILS_LENGTH = 500;

export interface ReportDialogProps {
  contentType: ReportContentType;
  contentId: string;
  contentTitle?: string;
  triggerLabel?: string;
  triggerVariant?: ButtonProps["variant"];
  triggerSize?: ButtonProps["size"];
  triggerClassName?: string;
  showLabel?: boolean;
}

export function ReportDialog({
  contentType,
  contentId,
  contentTitle,
  triggerLabel = "Report",
  triggerVariant = "ghost",
  triggerSize = "icon-sm",
  triggerClassName,
  showLabel = false,
}: ReportDialogProps) {
  const isMobile = useIsSmallScreen();
  const { success, error } = useToast();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string>("");
  const [details, setDetails] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [offerEmail, setOfferEmail] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submissionInFlight = useRef(false);

  const remaining = useMemo(
    () => Math.max(0, MAX_DETAILS_LENGTH - details.length),
    [details.length]
  );

  const resetForm = useCallback(() => {
    setReason("");
    setDetails("");
    setFormError(null);
    setOfferEmail(false);
  }, []);

  const emailReport = () => `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Content report")}&body=${encodeURIComponent([
    `Content: ${contentTitle ?? contentId} (${contentType}, ${contentId})`,
    `Reason: ${REPORT_REASONS.find((option) => option.value === reason)?.label ?? ""}`,
    ...(details.trim() ? ["", details.trim()] : []),
  ].join("\n"))}`;

  const handleSubmit = useCallback(async () => {
    if (submissionInFlight.current) return;
    if (!reason) {
      setFormError("Please select a reason.");
      return;
    }
    if (details.length > MAX_DETAILS_LENGTH) {
      setFormError("Details must be 500 characters or fewer.");
      return;
    }

    submissionInFlight.current = true;
    setSubmitting(true);
    setFormError(null);
    setOfferEmail(false);

    try {
      const response = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contentType,
          contentId,
          contentTitle,
          reason,
          details: details.trim() || undefined,
        }),
      });

      const decoded: unknown = await response.json().catch(() => null);
      const payload = decoded && typeof decoded === "object" && !Array.isArray(decoded)
        ? decoded as Record<string, unknown> : null;
      const hasReceipt = typeof payload?.reportId === "string" && payload.reportId.trim().length > 0;
      const alreadyReceived = response.status === 409 && payload?.error === "duplicate_report" && hasReceipt;
      if (!alreadyReceived && (!response.ok || payload?.success !== true || !hasReceipt)) {
        const message = response.status === 503
          ? "This form can't store reports right now, so your report was not sent."
          : typeof payload?.message === "string" && payload.message.trim()
            ? payload.message
            : typeof payload?.error === "string" && payload.error.trim()
              ? payload.error
              : "Your report could not be confirmed. Please retry.";
        setFormError(message);
        setOfferEmail(response.status === 503);
        error(message);
        return;
      }

      success(
        alreadyReceived ? "Report already received" : "Report submitted",
        alreadyReceived
          ? "We already received your report for this content. No additional submission is needed."
          : "Your report has been added to the moderation queue."
      );
      setOpen(false);
      resetForm();
    } catch {
      const message = "Your report could not be confirmed. Check your connection and retry.";
      setFormError(message);
      error(message);
    } finally {
      submissionInFlight.current = false;
      setSubmitting(false);
    }
  }, [contentType, contentId, contentTitle, details, error, reason, resetForm, success]);

  const form = (
    <div className="space-y-5">
      <div className="rounded-xl border border-border/60 bg-muted/40 p-4 text-sm text-muted-foreground">
        {siteHasStorage()
          ? "Reports are reviewed by a human moderator. Include the details that will help them assess this content."
          : `Your report goes by email to ${SUPPORT_EMAIL}. Include the details that help me assess this content.`}
      </div>

      <div className="space-y-2">
        <Label htmlFor="report-reason">Reason</Label>
        <Select
          value={reason}
          disabled={submitting}
          onValueChange={(value) => {
            setReason(value);
            setFormError(null);
          }}
        >
          <SelectTrigger id="report-reason" aria-invalid={Boolean(formError)}>
            <SelectValue placeholder="Select a reason" />
          </SelectTrigger>
          <SelectContent>
            {REPORT_REASONS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="report-details">Details (optional)</Label>
          <span className="text-xs text-muted-foreground">
            {remaining} characters left
          </span>
        </div>
        <Textarea
          id="report-details"
          value={details}
          onChange={(event) => setDetails(event.target.value)}
          placeholder="Add any extra context that helps us review this report."
          rows={4}
          maxLength={MAX_DETAILS_LENGTH}
          disabled={submitting}
        />
      </div>

      {formError && (
        <div role="alert" aria-live="assertive" className="text-sm text-destructive">
          {formError}
          {offerEmail && (
            <>
              {" "}
              <a href={emailReport()} className="font-medium underline">
                Send it by email instead
              </a>
              .
            </>
          )}
        </div>
      )}
    </div>
  );

  const actions = (
    <DialogFooter separated>
      <Button
        variant="outline"
        disabled={submitting}
        onClick={() => {
          setOpen(false);
          resetForm();
        }}
      >
        Cancel
      </Button>
      {siteHasStorage() ? (
        <Button
          onClick={handleSubmit}
          loading={submitting}
          disabled={submitting}
        >
          <ShieldAlert className="h-4 w-4" />
          Submit Report
        </Button>
      ) : (
        <Button asChild>
          <a
            href={emailReport()}
            onClick={(event) => {
              if (reason) return;
              event.preventDefault();
              setFormError("Please select a reason.");
            }}
          >
            <ShieldAlert className="h-4 w-4" />
            Write the email
          </a>
        </Button>
      )}
    </DialogFooter>
  );

  const dialogContent = (
    <>
      <DialogHeader>
        <DialogTitle>Report this content</DialogTitle>
        <DialogDescription>
          Tell me what&apos;s wrong so I can take a closer look.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>{form}</DialogBody>
      {actions}
    </>
  );

  const trigger = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant={triggerVariant}
          size={triggerSize}
          className={cn(
            showLabel && "gap-2",
            !showLabel && "text-neutral-500 hover:text-neutral-700 dark:text-neutral-400",
            triggerClassName
          )}
          onClick={(event) => {
            event.stopPropagation();
            setOpen(true);
          }}
          aria-label="Report this content"
        >
          <Flag className="h-4 w-4" />
          {showLabel && <span>{triggerLabel}</span>}
        </Button>
      </TooltipTrigger>
      <TooltipContent>Report this content</TooltipContent>
    </Tooltip>
  );

  if (isMobile) {
    return (
      <>
        {trigger}
        <BottomSheet
          open={open}
          onClose={() => {
            if (submissionInFlight.current) return;
            setOpen(false);
            resetForm();
          }}
          title="Report this content"
        >
          {form}
          <div className="pt-4">{actions}</div>
        </BottomSheet>
      </>
    );
  }

  return (
    <>
      {trigger}
      <Dialog open={open} onOpenChange={(nextOpen) => {
        if (submissionInFlight.current) return;
        if (!nextOpen) resetForm();
        setOpen(nextOpen);
      }}>
        <DialogContent size="sm">{dialogContent}</DialogContent>
      </Dialog>
    </>
  );
}

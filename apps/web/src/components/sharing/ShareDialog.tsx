"use client";

/**
 * ShareDialog - Modal for creating and managing share links
 *
 * Features:
 * - Generate shareable links for prompts, bundles, and workflows
 * - Optional password protection
 * - Configurable expiration
 * - Social sharing options (Twitter, LinkedIn)
 * - Copy to clipboard functionality
 */

import { useState, useCallback, useEffect } from "react";
import {
  Copy,
  Check,
  Link2,
  Lock,
  Unlock,
  Clock,
  Eye,
  Trash2,
  Twitter,
  Linkedin,
  Globe,
  Share2,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";
import { ClientDate } from "@/components/ClientDate";
import { cn } from "@/lib/utils";
import { copyToClipboard } from "@/lib/clipboard";
import { trackEvent } from "@/lib/analytics";
import { communityMutationError, ModerationRestrictionError } from "@/lib/moderation/moderation-client";
import { RestrictionDetailsLink } from "@/components/moderation/RestrictionDetailsLink";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import {
  MAX_COLLECTION_TITLE_LENGTH,
  shareCollectionSchema,
  shareWorkflowSchema,
  type ShareCollection,
} from "@/lib/share-links/share-content";

// Types
export type ShareableContentType =
  | "prompt"
  | "bundle"
  | "workflow"
  | "collection"
  | "pack"
  | "skill";

export interface ShareLink {
  linkCode: string;
  url: string;
  contentId?: string;
  contentTitle?: string;
  password: string | null;
  isPasswordProtected?: boolean;
  isActive?: boolean;
  expiresAt: string | null;
  viewCount: number;
  createdAt: string;
}

export interface ShareDialogProps {
  isOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  contentType: ShareableContentType;
  contentId: string;
  contentTitle: string;
  /** Ordered basket selection. The server assigns its collection ID. */
  collection?: ShareCollection;
  /** Reusable steps and notes, without session-filled variables or context. */
  workflow?: Workflow;
  /** Existing share link if one already exists */
  existingShare?: ShareLink | null;
  /** Whether the content is currently public (in Swap Meet) */
  isPublic?: boolean;
  /** Callback when a new share link is created */
  onShareCreated?: (share: ShareLink) => void;
  /** Callback when share link is revoked */
  onShareRevoked?: () => void;
  /** Callback when visibility is toggled */
  onVisibilityChange?: (isPublic: boolean) => void;
}

const EXPIRATION_OPTIONS = [
  { value: "never", label: "Never expires" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
];

const SHARE_REQUEST_TIMEOUT_MS = 30_000;

function createShareRequestSignal(): AbortSignal | undefined {
  if (typeof AbortSignal === "undefined") return undefined;
  const AbortSignalWithTimeout = AbortSignal as typeof AbortSignal & {
    timeout?: (milliseconds: number) => AbortSignal;
  };
  return typeof AbortSignalWithTimeout.timeout === "function"
    ? AbortSignalWithTimeout.timeout(SHARE_REQUEST_TIMEOUT_MS)
    : undefined;
}

function getShareRequestErrorMessage(err: unknown): string {
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return "Request timed out. Please try again.";
  }
  return err instanceof Error ? err.message : "Please try again";
}

function hasPassword(existingShare?: ShareLink | null): boolean {
  return Boolean(existingShare?.isPasswordProtected || existingShare?.password);
}

function getExpirationValue(existingShare?: ShareLink | null): string {
  return existingShare?.expiresAt ? "custom" : "never";
}

function getContentTypeLabel(contentType: ShareableContentType): string {
  switch (contentType) {
    case "prompt":
      return "Prompt";
    case "bundle":
      return "Bundle";
    case "workflow":
      return "Workflow";
    case "collection":
      return "Collection";
    case "pack":
      return "Pack";
    case "skill":
      return "Skill";
  }
}

export function ShareDialog({
  isOpen,
  open,
  onOpenChange,
  contentType,
  contentId,
  contentTitle,
  collection,
  workflow,
  existingShare,
  isPublic = false,
  onShareCreated,
  onShareRevoked,
  onVisibilityChange,
}: ShareDialogProps) {
  const { success, error: toastError } = useToast();
  const [copied, setCopied] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [restrictionMessage, setRestrictionMessage] = useState<string | null>(null);
  const isDialogOpen = isOpen ?? open ?? false;

  // Form state
  const [passwordEnabled, setPasswordEnabled] = useState(hasPassword(existingShare));
  const [password, setPassword] = useState("");
  const [expiration, setExpiration] = useState<string>(getExpirationValue(existingShare));
  const [collectionTitle, setCollectionTitle] = useState(collection?.title ?? contentTitle);

  // Derived state
  const shareUrl = existingShare?.url || null;
  const hasExistingShare = !!existingShare;
  const hasPasswordProtection = Boolean(
    existingShare?.isPasswordProtected || existingShare?.password
  );
  const contentTypeLabel = getContentTypeLabel(contentType);
  const displayTitle = existingShare?.contentTitle ??
    (contentType === "collection" ? collectionTitle.trim() || contentTitle : contentTitle);
  const validCollection = contentType !== "collection" || shareCollectionSchema.safeParse({
    title: collectionTitle.trim(), promptIds: collection?.promptIds,
  }).success;
  const validWorkflow = workflow === undefined ||
    (contentType === "workflow" && shareWorkflowSchema.safeParse(workflow).success);

  useEffect(() => {
    if (!isDialogOpen) return;

    setPasswordEnabled(hasPassword(existingShare));
    setRestrictionMessage(null);
    setPassword("");
    setExpiration(getExpirationValue(existingShare));
    setCollectionTitle(existingShare?.contentTitle ?? collection?.title ?? contentTitle);
  }, [isDialogOpen, existingShare, collection?.title, contentTitle]);

  const handleCopyLink = useCallback(async () => {
    if (!shareUrl) return;

    const result = await copyToClipboard(shareUrl);
    if (result.success) {
      setCopied(true);
      if ("vibrate" in navigator) navigator.vibrate(50);
      success("Link copied", "Share link copied to clipboard", { duration: 3000 });
      trackEvent("share_link_copy", { contentType, contentId });
      setTimeout(() => setCopied(false), 2000);
      return;
    }
    toastError("Failed to copy", "Please try again");
  }, [shareUrl, contentType, contentId, success, toastError]);

  const handleCreateShare = useCallback(async () => {
    if (isCreating || !validCollection || !validWorkflow) return;
    setIsCreating(true);
    setRestrictionMessage(null);
    try {
      const response = await fetch("/api/share", {
        method: "POST",
        signal: createShareRequestSignal(),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contentType,
          contentId,
          ...(contentType === "collection" && collection ? {
            collection: { title: collectionTitle.trim(), promptIds: collection.promptIds },
          } : {}),
          ...(contentType === "workflow" && workflow ? { workflow } : {}),
          password: passwordEnabled ? password : null,
          expiresIn: expiration !== "never" ? parseInt(expiration, 10) : null,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw communityMutationError(response.status, errorData, "Failed to create share link");
      }

      const data = await response.json();
      const newShare: ShareLink = {
        linkCode: data.linkCode,
        url: data.url,
        contentId: data.contentId ?? contentId,
        contentTitle: displayTitle,
        password: passwordEnabled ? password : null,
        isPasswordProtected: passwordEnabled,
        expiresAt: data.expiresAt,
        viewCount: 0,
        createdAt: new Date().toISOString(),
      };

      onShareCreated?.(newShare);
      success("Share link created", "Your content is now shareable", { duration: 3000 });
      trackEvent("share_link_create", { contentType, contentId });
    } catch (err) {
      toastError("Failed to create share link", getShareRequestErrorMessage(err));
      if (err instanceof ModerationRestrictionError) setRestrictionMessage(err.message);
    } finally {
      setIsCreating(false);
    }
  }, [
    contentType,
    contentId,
    collection,
    workflow,
    collectionTitle,
    displayTitle,
    isCreating,
    validCollection,
    validWorkflow,
    passwordEnabled,
    password,
    expiration,
    onShareCreated,
    success,
    toastError,
  ]);

  const handleRevokeShare = useCallback(async () => {
    if (!existingShare?.linkCode) return;

    setIsRevoking(true);
    try {
      const response = await fetch(`/api/share/${existingShare.linkCode}`, {
        method: "DELETE",
        signal: createShareRequestSignal(),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || "Failed to revoke link");
      }

      onShareRevoked?.();
      success("Share link revoked", "The link is no longer accessible", { duration: 3000 });
      trackEvent("share_link_revoke", { contentType, contentId });
    } catch (err) {
      toastError("Failed to revoke link", getShareRequestErrorMessage(err));
    } finally {
      setIsRevoking(false);
    }
  }, [existingShare?.linkCode, contentType, contentId, onShareRevoked, success, toastError]);

  const handleSocialShare = useCallback(
    (platform: "twitter" | "linkedin") => {
      if (!shareUrl) return;

      const text = `Check out "${displayTitle}" on JeffreysPrompts`;
      let url: string;

      if (platform === "twitter") {
        url = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(shareUrl)}`;
      } else {
        url = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`;
      }

      window.open(url, "_blank", "noopener,noreferrer,width=600,height=400");
      trackEvent("share_social", { platform, contentType, contentId });
    },
    [shareUrl, displayTitle, contentType, contentId]
  );

  const handleVisibilityToggle = useCallback(
    (checked: boolean) => {
      onVisibilityChange?.(checked);
      if (checked) {
        success(
          "Published to Swap Meet",
          "Your prompt is now visible to the community",
          { duration: 3000 }
        );
        trackEvent("prompt_publish", { contentId });
      } else {
        success(
          "Made private",
          "Your prompt is no longer visible in Swap Meet",
          { duration: 3000 }
        );
        trackEvent("prompt_unpublish", { contentId });
      }
    },
    [contentId, onVisibilityChange, success]
  );

  return (
    <Dialog open={isDialogOpen} onOpenChange={onOpenChange}>
      <DialogContent size="default">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Share2 className="h-5 w-5 text-primary" />
            Share {contentTypeLabel}
          </DialogTitle>
          <DialogDescription>
            Create a shareable link for &quot;{displayTitle}&quot;
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-6">
          {restrictionMessage && (
            <div role="alert" className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
              <p>{restrictionMessage}</p>
              <RestrictionDetailsLink />
            </div>
          )}
          {contentType === "workflow" && workflow && !hasExistingShare && (
            <p className="text-sm text-neutral-500">
              Share all {workflow.steps.length} steps in order, including handoff notes.
              Filled inputs and additional context stay in this browser. Later edits
              to your workflow will not change this link&apos;s saved definition.
            </p>
          )}
          {contentType === "collection" && !hasExistingShare && (
            <div className="space-y-2">
              <Label htmlFor="share-collection-title">Collection name</Label>
              <Input
                id="share-collection-title"
                value={collectionTitle}
                onChange={(event) => setCollectionTitle(event.target.value)}
                maxLength={MAX_COLLECTION_TITLE_LENGTH}
                disabled={isCreating}
              />
              <p className="text-sm text-neutral-500">
                Share these {collection?.promptIds.length ?? 0} prompts in their current order.
                Changing your basket later will not change this selection.
              </p>
            </div>
          )}
          {/* Make Public Section (for prompts only) */}
          {contentType === "prompt" && (
            <div className="rounded-lg border border-neutral-200 bg-neutral-50 p-4 dark:border-neutral-800 dark:bg-neutral-900/50">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div
                    className={cn(
                      "flex h-10 w-10 items-center justify-center rounded-full",
                      isPublic
                        ? "bg-emerald-100 dark:bg-emerald-900/30"
                        : "bg-neutral-200 dark:bg-neutral-800"
                    )}
                  >
                    {isPublic ? (
                      <Globe className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Lock className="h-5 w-5 text-neutral-500" />
                    )}
                  </div>
                  <div>
                    <p className="font-medium text-neutral-900 dark:text-white">
                      {isPublic ? "Public in Swap Meet" : "Private"}
                    </p>
                    <p className="text-sm text-neutral-500">
                      {isPublic
                        ? "Visible to all community members"
                        : "Only you can see this prompt"}
                    </p>
                  </div>
                </div>
                <Switch
                  checked={isPublic}
                  onCheckedChange={handleVisibilityToggle}
                />
              </div>
            </div>
          )}

          {/* Share Link Section */}
          <div className="space-y-4">
            <h3 className="text-sm font-medium text-neutral-900 dark:text-white">
              Share Link
            </h3>

            {hasExistingShare ? (
              <div className="space-y-4">
                {/* Link display */}
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Input
                      value={shareUrl || ""}
                      readOnly
                      icon={<Link2 className="h-4 w-4" />}
                      className="pr-4 font-mono text-sm"
                    />
                  </div>
                  <Button
                    variant="outline"
                    size="icon"
                    onClick={handleCopyLink}
                    className={cn(
                      "h-11 w-11 shrink-0",
                      copied && "text-emerald-600 dark:text-emerald-400"
                    )}
                  >
                    {copied ? (
                      <Check className="h-4 w-4" />
                    ) : (
                      <Copy className="h-4 w-4" />
                    )}
                  </Button>
                </div>

                {/* Stats */}
                <div className="flex items-center gap-4 text-sm text-neutral-500">
                  <div className="flex items-center gap-1.5">
                    <Eye className="h-4 w-4" />
                    <span>{existingShare.viewCount} views</span>
                  </div>
                  {hasPasswordProtection && (
                    <div className="flex items-center gap-1.5">
                      <Lock className="h-4 w-4" />
                      <span>Password protected</span>
                    </div>
                  )}
                  {existingShare.expiresAt && (
                    <div className="flex items-center gap-1.5">
                      <Clock className="h-4 w-4" />
                      <span>
                        Expires{" "}
                        <ClientDate date={existingShare.expiresAt} format="date" />
                      </span>
                    </div>
                  )}
                </div>

                {/* Revoke button */}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleRevokeShare}
                  disabled={isRevoking}
                  className="text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-900/20"
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {isRevoking ? "Revoking..." : "Revoke Link"}
                </Button>
              </div>
            ) : (
              <div className="space-y-4">
                {/* Password toggle */}
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    {passwordEnabled ? (
                      <Lock className="h-4 w-4 text-neutral-500" />
                    ) : (
                      <Unlock className="h-4 w-4 text-neutral-500" />
                    )}
                    <Label htmlFor="password-toggle" className="cursor-pointer">
                      Password protection
                    </Label>
                  </div>
                  <Switch
                    id="password-toggle"
                    checked={passwordEnabled}
                    onCheckedChange={setPasswordEnabled}
                  />
                </div>

                {passwordEnabled && (
                  <Input
                    type="password"
                    placeholder="Enter a password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    icon={<Lock className="h-4 w-4" />}
                  />
                )}

                {/* Expiration */}
                <div className="space-y-2">
                  <Label>Link expiration</Label>
                  <Select value={expiration} onValueChange={setExpiration}>
                    <SelectTrigger>
                      <Clock className="mr-2 h-4 w-4 text-neutral-500" />
                      <SelectValue placeholder="Select expiration" />
                    </SelectTrigger>
                    <SelectContent>
                      {EXPIRATION_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Create button */}
                <Button
                  onClick={handleCreateShare}
                  disabled={isCreating || !validCollection || !validWorkflow || (passwordEnabled && !password.trim())}
                  className="w-full"
                >
                  <Link2 className="mr-2 h-4 w-4" />
                  {isCreating ? "Creating..." : "Create Share Link"}
                </Button>
              </div>
            )}
          </div>

          {/* Social Sharing */}
          {hasExistingShare && (
            <div className="space-y-3">
              <h3 className="text-sm font-medium text-neutral-900 dark:text-white">
                Share on Social
              </h3>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={() => handleSocialShare("twitter")}
                  className="flex-1"
                >
                  <Twitter className="mr-2 h-4 w-4" />
                  Twitter
                </Button>
                <Button
                  variant="outline"
                  onClick={() => handleSocialShare("linkedin")}
                  className="flex-1"
                >
                  <Linkedin className="mr-2 h-4 w-4" />
                  LinkedIn
                </Button>
              </div>
            </div>
          )}
        </DialogBody>

        <DialogFooter separated>
          <Button variant="outline" onClick={() => onOpenChange?.(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default ShareDialog;

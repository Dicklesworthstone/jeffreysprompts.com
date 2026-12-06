"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { communityMutationError, ModerationRestrictionError } from "@/lib/moderation/moderation-client";
import { RestrictionDetailsLink } from "@/components/moderation/RestrictionDetailsLink";

export function FeatureCommentForm({ featureId }: { featureId: string }) {
  const router = useRouter();
  const [content, setContent] = useState("");
  const [userName, setUserName] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [moderationRestricted, setModerationRestricted] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !content.trim()) return;
    setPending(true);
    setMessage("");
    setModerationRestricted(false);
    try {
      const response = await fetch(`/api/roadmap/${encodeURIComponent(featureId)}/comments`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, userName }),
      });
      const result = await response.json();
      if (!response.ok) throw communityMutationError(response.status, result, "Unable to post your comment.");
      setContent("");
      setMessage("Comment posted.");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to post your comment.");
      setModerationRestricted(error instanceof ModerationRestrictionError);
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="space-y-1">
        <Label htmlFor="roadmap-comment">Add a comment</Label>
        <Textarea id="roadmap-comment" required maxLength={2000} value={content} disabled={pending}
          onChange={event => setContent(event.target.value)} rows={3} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="roadmap-comment-name">Name (optional)</Label>
        <Input id="roadmap-comment-name" maxLength={80} value={userName} disabled={pending}
          onChange={event => setUserName(event.target.value)} placeholder="Anonymous" />
      </div>
      <Button type="submit" disabled={pending || !content.trim()}>{pending ? "Posting…" : "Post comment"}</Button>
      <div role="status" className="space-y-2 text-sm text-muted-foreground">
        {message && <p>{message}</p>}
        {moderationRestricted && <RestrictionDetailsLink />}
      </div>
    </form>
  );
}

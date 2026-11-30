"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export function FeatureCommentForm({ featureId }: { featureId: string }) {
  const router = useRouter();
  const [content, setContent] = useState("");
  const [userName, setUserName] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !content.trim()) return;
    setPending(true);
    setMessage("");
    try {
      const response = await fetch(`/api/roadmap/${encodeURIComponent(featureId)}/comments`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, userName }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "Unable to post your comment.");
      setContent("");
      setMessage("Comment posted.");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to post your comment.");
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
      <p role="status" className="text-sm text-muted-foreground">{message}</p>
    </form>
  );
}

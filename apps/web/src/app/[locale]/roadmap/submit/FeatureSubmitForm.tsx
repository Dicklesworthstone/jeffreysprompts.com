"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card } from "@/components/ui/card";
import { Loader2, CheckCircle2 } from "lucide-react";
import { localizeHref } from "@/i18n/config";
import { communityMutationError, ModerationRestrictionError } from "@/lib/moderation/moderation-client";
import { RestrictionDetailsLink } from "@/components/moderation/RestrictionDetailsLink";

interface FormState {
  title: string;
  description: string;
  useCase: string;
}

interface FeatureSubmitFormProps {
  locale: string;
}

export function FeatureSubmitForm({ locale }: FeatureSubmitFormProps) {
  const router = useRouter();
  const [form, setForm] = useState<FormState>({
    title: "",
    description: "",
    useCase: "",
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moderationRestricted, setModerationRestricted] = useState(false);
  // Ref-based guard to prevent double submission on fast double-click
  // (React state updates are async, so button can be clicked twice before disabled)
  const isSubmittingRef = useRef(false);
  const redirectTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimeoutRef.current !== null) {
        window.clearTimeout(redirectTimeoutRef.current);
      }
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Guard against double submission using ref (synchronous check)
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;

    setError(null);
    setModerationRestricted(false);
    setIsSubmitting(true);

    try {
      const response = await fetch("/api/roadmap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: form.title,
          description: form.description,
          useCase: form.useCase || undefined,
          userName: "Anonymous",
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw communityMutationError(response.status, data, "Failed to submit feature request");
      }

      setIsSuccess(true);

      // Redirect to the new feature page after a short delay
      redirectTimeoutRef.current = window.setTimeout(() => {
        router.push(localizeHref(locale, `/roadmap/${data.feature.id}`));
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
      setModerationRestricted(err instanceof ModerationRestrictionError);
      isSubmittingRef.current = false;
    } finally {
      setIsSubmitting(false);
    }
  };

  const updateField = (field: keyof FormState, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setError(null);
    setModerationRestricted(false);
  };

  if (isSuccess) {
    return (
      <Card className="p-8 text-center">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-emerald-500/10 mb-4">
          <CheckCircle2 className="h-6 w-6 text-emerald-500" />
        </div>
        <h2 className="text-xl font-bold mb-2">Feature Submitted!</h2>
        <p className="text-muted-foreground">
          Thanks for your suggestion. Redirecting to your feature request...
        </p>
      </Card>
    );
  }

  return (
    <Card className="p-6">
      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Title */}
        <div className="space-y-2">
          <Label htmlFor="title">
            Feature Title <span className="text-destructive">*</span>
          </Label>
          <Input
            id="title"
            placeholder="e.g., Add prompt version history"
            value={form.title}
            onChange={(e) => updateField("title", e.target.value)}
            maxLength={100}
            required
          />
          <p className="text-xs text-muted-foreground">
            {form.title.length}/100 characters
          </p>
        </div>

        {/* Description */}
        <div className="space-y-2">
          <Label htmlFor="description">
            Description <span className="text-destructive">*</span>
          </Label>
          <Textarea
            id="description"
            placeholder="Describe the feature in detail. What problem does it solve? How should it work?"
            value={form.description}
            onChange={(e) => updateField("description", e.target.value)}
            rows={5}
            maxLength={2000}
            required
          />
          <p className="text-xs text-muted-foreground">
            {form.description.length}/2000 characters (minimum 20)
          </p>
        </div>

        {/* Use Case */}
        <div className="space-y-2">
          <Label htmlFor="useCase">Use Case (Optional)</Label>
          <Textarea
            id="useCase"
            placeholder="Who would use this feature? What's a typical scenario where this would be helpful?"
            value={form.useCase}
            onChange={(e) => updateField("useCase", e.target.value)}
            rows={3}
            maxLength={1000}
          />
          <p className="text-xs text-muted-foreground">
            Explain who benefits and how they&apos;d use this feature
          </p>
        </div>

        {/* Error */}
        {error && (
          <div role="alert" className="space-y-2 p-3 rounded-lg bg-destructive/10 border border-destructive/30 text-destructive text-sm">
            <p>{error}</p>
            {moderationRestricted && <RestrictionDetailsLink />}
          </div>
        )}

        {/* Submit */}
        <div className="flex gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => router.push(localizeHref(locale, "/roadmap"))}
            disabled={isSubmitting}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={
              isSubmitting ||
              form.title.length < 5 ||
              form.description.length < 20
            }
            className="flex-1"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Submitting...
              </>
            ) : (
              "Submit Feature Request"
            )}
          </Button>
        </div>
      </form>
    </Card>
  );
}

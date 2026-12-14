"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { getCommunityPrompt } from "@/lib/swap-meet/data";
import type { CommunityPrompt } from "@/lib/swap-meet/types";
import { PromptCategorySchema, PromptSchema } from "@jeffreysprompts/core/prompts";
import { useRegistry } from "@/contexts/registry-context";
import type { Prompt, PromptCategory } from "@jeffreysprompts/core/prompts/types";
import { Github, ExternalLink, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ContributionPreparationPreview, ContributionVariableEditor } from "@/components/contribution-inputs";
import { PersonalPromptLibrary, downloadPersonalPromptJson } from "@/components/personal-prompt-library";
import { parsePersonalPromptDefinition, type SavedPersonalPrompt, type SavedPersonalPromptReference } from "@/lib/personal-prompt-record";
import { getSavedPersonalPrompt, usePersonalPromptLibrary } from "@/lib/personal-prompt-library";
import { PERSONAL_PROMPT_LINK_EVENT, readPersonalPromptLink } from "@/lib/personal-prompt-link";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import {
  CONTRIBUTION_DRAFT_KEY,
  buildContributionPrompt,
  contributionDraftFromPrompt,
  contributionSlug,
  createContributionDraft,
  getContributionVariables,
  restoreContributionDraft,
  validateContributionVariables,
  type ContributionDraft,
  type ContributionVariableDraft,
} from "@/lib/contribution-draft";

const REPOSITORY = "https://github.com/Dicklesworthstone/jeffreysprompts.com";
// Leave room for GitHub's redirects and intermediary request-target limits.
const MAX_PREFILLED_URL_LENGTH = 7000;

const fieldHints: Record<string, string> = {
  id: "Use a lowercase ID starting with a letter, with single hyphens between words.",
  title: "Enter a title of 1–100 characters.",
  description: "Enter a description of 1–200 characters.",
  tags: "Enter at least one tag using lowercase letters, digits or hyphens.",
  author: "Enter the author's name.",
  twitter: "Enter a handle starting with @, or leave it empty.",
  content: "Write at least 20 characters of prompt content.",
};

export default function ContributePage() {
  return (
    <Suspense fallback={
      <main className="container-wide py-12" aria-busy="true">
        <h1 className="text-2xl font-bold">Contribute a prompt</h1>
        <p role="status">Loading prompt editor…</p>
      </main>
    }>
      <ContributionBySource />
    </Suspense>
  );
}

function ContributionBySource() {
  const sourceId = useSearchParams()?.get("fork");
  const pathname = usePathname();
  if (sourceId == null) return <ContributionEditor key="new" />;
  const source = getCommunityPrompt(sourceId);
  if (!source) return (
    <main className="container-wide py-12">
      <h1 className="text-2xl font-bold">Community prompt unavailable</h1>
      <Link className="underline" href={pathname || "/contribute"}>Start a new contribution</Link>
    </main>
  );
  return <ContributionEditor key={source.id} source={source} />;
}

function ContributionEditor({ source }: { source?: CommunityPrompt }) {
  const { promptsMap } = useRegistry();
  const initialDraft = useMemo(() => {
    const empty = createContributionDraft(new Date().toISOString().slice(0, 10));
    if (!source) return empty;
    return { ...empty, title: source.title, description: source.description,
      category: source.category, tagsInput: source.tags.join(", "),
      author: source.author.displayName, content: source.content,
      whenToUseInput: source.whenToUse?.join("\n") ?? "",
      tipsInput: source.tips?.join("\n") ?? "",
      variables: (source.variables ?? []).map((variable) => ({
        name: variable.name, label: variable.label, type: variable.type,
        required: variable.required ?? false, description: variable.description ?? "",
        optionsText: variable.options?.join("\n") ?? "", defaultValue: variable.default ?? "",
      })),
    };
  }, [source]);
  // Each editor keeps its open draft and prepared inputs local to its own tab.
  // The personal library separately synchronizes records with revision guards.
  const draftKey = source ? `${CONTRIBUTION_DRAFT_KEY}:fork:${source.id}` : CONTRIBUTION_DRAFT_KEY;
  const [storedDraft, setStoredDraft, clearStoredDraft] = useLocalStorage<ContributionDraft>(draftKey, initialDraft, { syncTabs: false });
  const form = useMemo(() => restoreContributionDraft(storedDraft, initialDraft), [storedDraft, initialDraft]);
  const { title, id, idTouched, description, category, tagsInput, author, twitter, content, whenToUseInput, tipsInput } = form;
  const [previewGeneration, setPreviewGeneration] = useState(0);
  const editorGeneration = useRef(0);
  const personalLibrary = usePersonalPromptLibrary();
  const handledPersonalLink = useRef<string | null>(null);
  const [personalLinkError, setPersonalLinkError] = useState<string | null>(null);

  function updateDraft(changes: Partial<ContributionDraft>) {
    setStoredDraft((current) => ({ ...restoreContributionDraft(current, initialDraft), ...changes }));
  }

  function updateVariable(variable: ContributionVariableDraft) {
    setStoredDraft((current) => {
      const restored = restoreContributionDraft(current, initialDraft);
      return { ...restored, variables: [...restored.variables.filter((item) => item.name !== variable.name), variable] };
    });
  }

  function clearDraft() {
    const message = source ? "Discard your edits and restore the original community prompt?" : "Clear this saved prompt draft and its preview values?";
    if (!window.confirm(message)) return;
    editorGeneration.current++;
    clearStoredDraft();
    setPreviewGeneration(editorGeneration.current);
  }

  const openPersonalPrompt = useCallback((prompt: Prompt, reference?: SavedPersonalPromptReference, generation?: number): boolean => {
    if (source || (generation !== undefined && generation !== editorGeneration.current)) return false;
    let opened = false;
    // The functional setter reads the latest draft, including typing while a
    // selected file was being read. Cancellation keeps that entire draft.
    setStoredDraft((current) => {
      const latest = restoreContributionDraft(current, initialDraft);
      const empty = createContributionDraft(latest.created);
      const nonempty = Object.entries(latest).some(([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(empty[key as keyof ContributionDraft]));
      if (nonempty && !window.confirm("Replace the current prompt draft and its prepared values? Saved personal prompts and downloaded copies will be kept.")) return current;
      editorGeneration.current++;
      opened = true;
      return contributionDraftFromPrompt(prompt, reference);
    });
    if (opened) setPreviewGeneration(editorGeneration.current);
    return opened;
  }, [source, setStoredDraft, initialDraft]);

  const receivePersonalLink = useCallback((event?: Event) => {
    if (source) return;
    const hash = window.location.hash;
    // Clicking the same result again is an explicit request to reopen the
    // latest record. Ordinary rerenders must never replace ongoing edits.
    if (event?.type === PERSONAL_PROMPT_LINK_EVENT) handledPersonalLink.current = null;
    if (handledPersonalLink.current === hash) return;
    handledPersonalLink.current = hash;
    setPersonalLinkError(null);
    try {
      const id = readPersonalPromptLink(hash);
      if (id === null) return;
      const saved = getSavedPersonalPrompt(id);
      openPersonalPrompt(saved.prompt, { id: saved.id, revision: saved.revision });
    } catch (cause) {
      setPersonalLinkError(cause instanceof Error ? cause.message : "This personal prompt could not be opened.");
    }
  }, [source, openPersonalPrompt]);

  useEffect(() => {
    // Hydrate the device library and existing draft before replacing anything.
    if (!personalLibrary.ready || source) return;
    window.addEventListener("hashchange", receivePersonalLink);
    window.addEventListener("popstate", receivePersonalLink);
    window.addEventListener(PERSONAL_PROMPT_LINK_EVENT, receivePersonalLink);
    let active = true;
    queueMicrotask(() => { if (active) receivePersonalLink(); });
    return () => {
      active = false;
      window.removeEventListener("hashchange", receivePersonalLink);
      window.removeEventListener("popstate", receivePersonalLink);
      window.removeEventListener(PERSONAL_PROMPT_LINK_EVENT, receivePersonalLink);
    };
  }, [personalLibrary.ready, source, receivePersonalLink]);

  function attachSavedPrompt(saved: SavedPersonalPrompt, generation: number) {
    if (generation !== editorGeneration.current) return;
    setStoredDraft((current) => {
      if (generation !== editorGeneration.current) return current;
      return {
        ...restoreContributionDraft(current, initialDraft),
        personalReference: { id: saved.id, revision: saved.revision },
      };
    });
  }

  const suggestedId = useMemo(() => contributionSlug(title), [title]);
  const displayId = idTouched ? id : suggestedId;

  const variableDrafts = useMemo(() => getContributionVariables(content, form.variables), [content, form.variables]);
  const draft = useMemo(() => buildContributionPrompt(form), [form]);
  const variableIssues = useMemo(() => validateContributionVariables(draft.variables ?? []), [draft.variables]);
  const validation = useMemo(() => PromptSchema.safeParse(draft), [draft]);
  const errors = new Map<string, string>();
  if (!validation.success) {
    for (const issue of validation.error.issues) {
      const field = String(issue.path[0]);
      errors.set(field, fieldHints[field] ?? issue.message);
    }
  }
  if (variableIssues.length) errors.set("variables", "Complete the variable definitions before exporting or submitting.");
  if (!content.trim()) errors.set("content", fieldHints.content);
  let reusablePrompt: Prompt | null = null;
  if (!errors.size) {
    try { reusablePrompt = parsePersonalPromptDefinition(draft); }
    catch (cause) { errors.set("definition", cause instanceof Error ? cause.message : "This prompt definition is invalid."); }
  }
  const submissionErrors = new Map(errors);
  if (promptsMap.has(draft.id)) submissionErrors.set("id", "This ID is already in the catalog. Choose a unique ID for a public submission.");

  // JSON objects are valid TypeScript entries too. Serialize once so the
  // preview, clipboard, GitHub handoff and local CLI file agree on the exact prompt text.
  const tsEntry = JSON.stringify(draft, null, 2);
  const issueBody = [
    "## Prompt submission", "", "Registry entry", "",
    "```ts", tsEntry, "```", "", "## Notes", "",
    "- Why this prompt is useful:", "- Example usage:",
    source ? `- Adapted from [${source.title}](https://jeffreysprompts.com/swap-meet/${source.id}) by ${source.author.displayName}.` : "- Attribution:",
  ].join("\n");
  const params = new URLSearchParams({ title: "Prompt submission: " + draft.title, body: issueBody });
  const needsPaste =
    REPOSITORY.length + "/compare?expand=1&".length + params.toString().length > MAX_PREFILLED_URL_LENGTH;
  if (needsPaste) params.delete("body");
  const issueUrl = REPOSITORY + "/issues/new?" + params;
  const prUrl = REPOSITORY + "/compare?expand=1&" + params;

  function downloadPrompt() {
    if (reusablePrompt) downloadPersonalPromptJson(reusablePrompt);
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-emerald-50/40 via-white to-white dark:from-neutral-950 dark:via-neutral-950 dark:to-neutral-900">
      <div className="border-b border-border/60">
        <div className="container-wide py-12">
          <div className="flex flex-col gap-4">
            <div className="inline-flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-300 bg-emerald-100/70 dark:bg-emerald-900/30 px-3 py-1 rounded-full w-fit">
              <Sparkles className="h-4 w-4" />
              Contribute a prompt
            </div>
            <h1 className="text-4xl font-bold text-neutral-900 dark:text-white">
              {source ? "Edit your copy" : "Create and keep your own prompts"}
            </h1>
            <p className="text-lg text-neutral-600 dark:text-neutral-400 max-w-2xl">
              Write reusable templates, save personal copies in this browser, and import or download
              editable JSON. Prepare a prompt for use, or share it through a GitHub contribution.
            </p>
            {source && <p className="text-sm">Adapted from {source.title} by {source.author.displayName}.</p>}
            <div className="flex flex-wrap items-center gap-3 text-sm text-neutral-500 dark:text-neutral-400">
              <span className="inline-flex items-center gap-2">
                <Github className="h-4 w-4" />
                Submissions go to GitHub
              </span>
              <span>•</span>
              <Link
                href="/"
                className="inline-flex items-center gap-1 hover:text-neutral-900 dark:hover:text-neutral-100"
              >
                Browse prompts
                <ExternalLink className="h-4 w-4" />
              </Link>
            </div>
          </div>
        </div>
      </div>

      <div className="container-wide py-12">
        {personalLinkError && (
          <div role="alert" className="mb-6 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <p className="font-medium">The linked personal prompt could not be opened.</p>
            <p className="mt-1">{personalLinkError}</p>
            <Button className="mt-3" variant="outline" size="sm" onClick={() => {
              handledPersonalLink.current = null;
              receivePersonalLink();
            }}>Retry</Button>
          </div>
        )}
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-4">
                <CardTitle>Prompt details</CardTitle>
                <Button variant="ghost" size="sm" onClick={clearDraft}>{source ? "Reset fork" : "Clear draft"}</Button>
              </div>
              <p className="text-sm text-muted-foreground">Your prompt definition is saved in this browser as you edit.</p>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="prompt-title">Title</Label>
                  <Input
                    id="prompt-title"
                    maxLength={100}
                    value={title}
                    onChange={(event) => updateDraft({ title: event.target.value })}
                    placeholder="The Idea Wizard"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="prompt-id">Prompt ID (kebab-case)</Label>
                  <Input
                    id="prompt-id"
                    value={displayId}
                    onChange={(event) => {
                      updateDraft({ idTouched: true, id: event.target.value.toLowerCase() });
                    }}
                    placeholder="idea-wizard"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="prompt-description">Description</Label>
                <Textarea
                  id="prompt-description"
                  maxLength={200}
                  value={description}
                  onChange={(event) => updateDraft({ description: event.target.value })}
                  placeholder="Generate and evaluate improvement ideas for any project"
                  rows={3}
                />
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="prompt-category">Category</Label>
                  <Select
                    value={category}
                    onValueChange={(value) => updateDraft({ category: value as PromptCategory })}
                  >
                    <SelectTrigger id="prompt-category">
                      <SelectValue placeholder="Select a category" />
                    </SelectTrigger>
                    <SelectContent>
                      {PromptCategorySchema.options.map((cat) => (
                        <SelectItem key={cat} value={cat}>
                          {cat}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="prompt-tags">Tags (comma separated)</Label>
                  <Input
                    id="prompt-tags"
                    value={tagsInput}
                    onChange={(event) => updateDraft({ tagsInput: event.target.value })}
                    placeholder="brainstorming, improvement, ultrathink"
                  />
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="prompt-author">Author</Label>
                  <Input
                    id="prompt-author"
                    value={author}
                    onChange={(event) => updateDraft({ author: event.target.value })}
                    placeholder="Your name"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="prompt-twitter">Twitter (optional)</Label>
                  <Input
                    id="prompt-twitter"
                    value={twitter}
                    onChange={(event) => updateDraft({ twitter: event.target.value })}
                    placeholder="@handle"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="prompt-content">Prompt content</Label>
                <Textarea
                  id="prompt-content"
                  value={content}
                  onChange={(event) => updateDraft({ content: event.target.value })}
                  placeholder="Write the full prompt text here. Variables like {{PROJECT_NAME}} are allowed."
                  rows={8}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="prompt-when">When to use (one per line)</Label>
                <Textarea
                  id="prompt-when"
                  value={whenToUseInput}
                  onChange={(event) => updateDraft({ whenToUseInput: event.target.value })}
                  placeholder="When starting a new feature\nWhen reviewing a codebase"
                  rows={4}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="prompt-tips">Tips (one per line)</Label>
                <Textarea
                  id="prompt-tips"
                  value={tipsInput}
                  onChange={(event) => updateDraft({ tipsInput: event.target.value })}
                  placeholder="Run this at the start of a session\nFocus on the top 3 ideas"
                  rows={4}
                />
              </div>
              <ContributionVariableEditor variables={variableDrafts} issues={variableIssues} onChange={updateVariable} />
            </CardContent>
          </Card>

          <div className="space-y-6">
            <PersonalPromptLibrary prompt={reusablePrompt} reference={form.personalReference}
              generation={previewGeneration} allowReplace={!source}
              onOpen={openPersonalPrompt} onSaved={attachSavedPrompt} />
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-4">
                  <CardTitle>TypeScript preview</CardTitle>
                  {errors.size === 0 && (
                    <CopyButton
                      text={tsEntry}
                      variant="inline"
                      label="Copy entry"
                      showPreview={false}
                      successMessage="TypeScript entry copied"
                    />
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge variant="secondary">{category}</Badge>
                  {draft.tags.map((tag, index) => (
                    <Badge key={tag + ":" + index} variant="outline" className="text-xs">
                      {tag}
                    </Badge>
                  ))}
                </div>
                <pre id="prompt-definition" aria-label="Prompt definition" className="whitespace-pre-wrap rounded-lg bg-muted/60 p-4 text-xs font-mono text-neutral-700 dark:text-neutral-200">
                  {tsEntry}
                </pre>
              </CardContent>
            </Card>

            <ContributionPreparationPreview key={previewGeneration} prompt={reusablePrompt} />

            <Card>
              <CardHeader>
                <div className="flex items-center justify-between gap-4">
                  <CardTitle>Submit your prompt</CardTitle>
                  {submissionErrors.size === 0 && (
                    <CopyButton
                      text={issueBody}
                      variant="inline"
                      label="Copy issue body"
                      showPreview={false}
                      successMessage="Issue body copied"
                    />
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                {errors.size === 0 && (
                  <>
                    <Button variant="outline" onClick={downloadPrompt}>Download prompt JSON</Button>
                    <p className="text-sm text-muted-foreground">
                      Save the file in your CLI’s local prompt directory. Find it with <code>jfp config get localPrompts.dir</code>,
                      then run <code>jfp show {draft.id}</code>.
                    </p>
                  </>
                )}
                {submissionErrors.size > 0 ? (
                  <>
                    <p className="text-sm font-medium">Complete these fields for a public submission.</p>
                    <ul className="list-disc space-y-1 pl-5 text-sm">
                      {Array.from(submissionErrors, ([field, message]) => (
                        <li key={field}><a className="underline" href={`#prompt-${field}`}>{message}</a></li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <div className="flex flex-col gap-3">
                    {needsPaste && (
                      <p className="text-sm font-medium">
                        This entry is too long to prefill a GitHub link. Copy the issue body above and paste it into your GitHub draft, or link to the downloaded JSON in your fork.
                      </p>
                    )}
                    <Button asChild className="justify-between">
                      <a href={issueUrl} target="_blank" rel="noopener noreferrer">
                        Open GitHub issue
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </Button>
                    <Button asChild variant="outline" className="justify-between">
                      <a href={prUrl} target="_blank" rel="noopener noreferrer">
                        Compare branches for a pull request
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Contribution checklist</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2 text-sm text-muted-foreground list-disc list-inside">
                  <li>Keep prompts concrete, actionable, and tested in real work.</li>
                  <li>Use kebab-case IDs that will not need to change later.</li>
                  <li>Include 2-4 solid when-to-use items and tips.</li>
                  <li>Attribute authorship clearly.</li>
                </ul>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}

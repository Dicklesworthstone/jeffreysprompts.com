"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  MAX_PERSONAL_PROMPT_BYTES, parsePersonalPromptJson, serializePersonalPrompt,
  type SavedPersonalPrompt, type SavedPersonalPromptReference,
} from "@/lib/personal-prompt-record";
import {
  getSavedPersonalPrompt, removeSavedPersonalPrompt, savePersonalPrompt, usePersonalPromptLibrary,
} from "@/lib/personal-prompt-library";

export function downloadPersonalPromptJson(prompt: Prompt) {
  const content = serializePersonalPrompt(prompt);
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = prompt.id + ".json";
  document.body.appendChild(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

interface PersonalPromptLibraryProps {
  prompt: Prompt | null;
  reference?: SavedPersonalPromptReference;
  generation: number;
  allowReplace?: boolean;
  onOpen: (prompt: Prompt, reference?: SavedPersonalPromptReference, generation?: number) => boolean;
  onSaved: (saved: SavedPersonalPrompt, generation: number) => void;
}

/** Saved templates remain separate from the public catalog and prepared inputs. */
export function PersonalPromptLibrary({
  prompt, reference, generation, allowReplace = true, onOpen, onSaved,
}: PersonalPromptLibraryProps) {
  const library = usePersonalPromptLibrary();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [readingGeneration, setReadingGeneration] = useState<number | null>(null);
  const readToken = useRef(0);
  const actionToken = useRef(0);
  const busy = useRef(false);

  useEffect(() => { readToken.current++; }, [generation]);
  useEffect(() => () => {
    readToken.current++;
    actionToken.current++;
  }, []);

  function reportFailure(cause: unknown) {
    setError(cause instanceof Error ? cause.message : "This personal prompt action could not be completed. Please try again.");
    setStatus(null);
  }

  async function saveCurrent(asCopy: boolean) {
    if (!prompt || busy.current) return;
    busy.current = true;
    const token = ++actionToken.current;
    const openedGeneration = generation;
    setPending("Saving personal prompt…");
    setError(null);
    setStatus(null);
    try {
      const saved = await savePersonalPrompt(prompt, asCopy ? undefined : reference);
      if (token !== actionToken.current) return;
      onSaved(saved, openedGeneration);
      setStatus("Saved “" + saved.prompt.title + "” to My prompts.");
    } catch (cause) {
      if (token === actionToken.current) reportFailure(cause);
    } finally {
      if (token === actionToken.current) {
        busy.current = false;
        setPending(null);
      }
    }
  }

  async function importFile(file: File | undefined) {
    const token = ++readToken.current;
    const openedGeneration = generation;
    setReadingGeneration(file ? generation : null);
    setError(null);
    setStatus(null);
    if (!file) return;
    try {
      if (file.size > MAX_PERSONAL_PROMPT_BYTES) throw new Error("Personal prompt JSON must be 256 KiB or smaller.");
      const bytes = await file.arrayBuffer();
      if (token !== readToken.current) return;
      if (bytes.byteLength > MAX_PERSONAL_PROMPT_BYTES) throw new Error("Personal prompt JSON must be 256 KiB or smaller.");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new Error("This file is not valid UTF-8. Choose an editable JSON prompt file."); }
      const imported = parsePersonalPromptJson(text);
      if (onOpen(imported, undefined, openedGeneration)) {
        setStatus("Imported “" + imported.title + "”. Save it to My prompts when ready.");
      }
    } catch (cause) {
      if (token === readToken.current) reportFailure(cause);
    } finally {
      if (token === readToken.current) setReadingGeneration(null);
    }
  }

  function openSaved(id: string) {
    readToken.current++;
    setReadingGeneration(null);
    setError(null);
    setStatus(null);
    try {
      const latest = getSavedPersonalPrompt(id);
      if (onOpen(latest.prompt, { id: latest.id, revision: latest.revision })) {
        setStatus("Opened “" + latest.prompt.title + "” for editing.");
      }
    } catch (cause) { reportFailure(cause); }
  }

  async function actOnSaved(entry: SavedPersonalPrompt, action: "duplicate" | "remove" | "download") {
    if (busy.current) return;
    if (action === "remove" && !window.confirm(
      "Remove “" + entry.prompt.title + "” from My prompts? Your current editor and downloaded copies will be kept.",
    )) return;
    busy.current = true;
    const token = ++actionToken.current;
    setPending(action === "remove" ? "Removing personal prompt…" : action === "duplicate" ? "Duplicating personal prompt…" : null);
    setError(null);
    setStatus(null);
    try {
      if (action === "remove") {
        await removeSavedPersonalPrompt({ id: entry.id, revision: entry.revision });
        if (token === actionToken.current) setStatus("Removed “" + entry.prompt.title + "” from My prompts.");
      } else {
        const latest = getSavedPersonalPrompt(entry.id);
        if (action === "duplicate") {
          const copy = await savePersonalPrompt(latest.prompt);
          if (token === actionToken.current) setStatus("Created an independent copy of “" + copy.prompt.title + "”.");
        } else {
          downloadPersonalPromptJson(latest.prompt);
          setStatus("Downloaded editable JSON for “" + latest.prompt.title + "”.");
        }
      }
    } catch (cause) {
      if (token === actionToken.current) reportFailure(cause);
    } finally {
      if (token === actionToken.current) {
        busy.current = false;
        setPending(null);
      }
    }
  }

  return (
    <Card id="my-prompts">
      <CardHeader>
        <CardTitle>My prompts</CardTitle>
        <p className="text-sm text-muted-foreground">
          Keep reusable templates in this browser. Download editable JSON to move them to another device.
          Prepared values and additional context stay in the preview.
        </p>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-wrap gap-2">
          <Button disabled={!prompt || !!pending || !library.ready} onClick={() => void saveCurrent(false)}>
            {reference ? "Save changes" : "Save personal prompt"}
          </Button>
          {reference && <Button variant="outline" disabled={!prompt || !!pending || !library.ready} onClick={() => void saveCurrent(true)}>Save a copy</Button>}
        </div>
        {!prompt && <p className="text-sm text-muted-foreground">Complete the prompt details and variable definitions to save a template.</p>}
        {allowReplace ? (
          <div className="space-y-2">
            <Label htmlFor="personal-prompt-import">Import prompt JSON</Label>
            <input id="personal-prompt-import" type="file" accept=".json,application/json"
              className="block w-full rounded-lg border p-2 text-sm"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                void importFile(file);
              }} />
            <p className="text-xs text-muted-foreground">Editable prompt definitions, up to 256 KiB. Import opens the editor before saving.</p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            <Link href="/contribute#my-prompts" className="underline">Open My prompts in the main editor</Link> to open or import another template.
            Your community fork stays saved here.
          </p>
        )}
        {readingGeneration === generation && <p role="status" className="text-sm">Reading prompt JSON…</p>}
        {pending && <p role="status" className="text-sm">{pending}</p>}
        {status && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{status}</p>}
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        {library.storageError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{library.storageError}</p>}
        {library.unreadableCount > 0 && (
          <p role="alert" className="text-sm text-amber-700 dark:text-amber-300">
            {library.unreadableCount} saved {library.unreadableCount === 1 ? "record could" : "records could"} not be read.
            Their stored data has been left unchanged. Valid prompts are available below.
          </p>
        )}
        {!library.ready ? <p className="text-sm">Loading personal prompts…</p> : library.entries.length ? (
          <ul aria-label="Saved personal prompts" className="space-y-3">
            {library.entries.map((entry) => (
              <li key={entry.id} aria-label={"Saved personal prompt " + entry.prompt.title} className="space-y-3 rounded-lg border p-3">
                <div>
                  <h3 className="font-medium">{entry.prompt.title}</h3>
                  <p className="text-xs text-muted-foreground">{entry.prompt.id} · v{entry.prompt.version}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {allowReplace && <Button size="sm" variant="outline" aria-label={"Open " + entry.prompt.title} onClick={() => openSaved(entry.id)}>Open</Button>}
                  <Button size="sm" variant="outline" disabled={!!pending} aria-label={"Duplicate " + entry.prompt.title} onClick={() => void actOnSaved(entry, "duplicate")}>Duplicate</Button>
                  <Button size="sm" variant="outline" disabled={!!pending} aria-label={"Download JSON for " + entry.prompt.title} onClick={() => void actOnSaved(entry, "download")}>Download JSON</Button>
                  <Button size="sm" variant="ghost" disabled={!!pending} aria-label={"Remove " + entry.prompt.title} onClick={() => void actOnSaved(entry, "remove")}>Remove</Button>
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-muted-foreground">No personal prompts saved yet.</p>}
      </CardContent>
    </Card>
  );
}

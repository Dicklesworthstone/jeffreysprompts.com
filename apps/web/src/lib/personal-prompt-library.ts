"use client";

import { useSyncExternalStore } from "react";
import { z } from "zod";
import {
  PERSONAL_PROMPT_PREFIX, savedPersonalPromptReferenceSchema as referenceSchema,
  parsePersonalPromptDefinition, parseSavedPersonalPromptRecord, readSavedPersonalPromptRecords,
  type SavedPersonalPrompt, type SavedPersonalPromptReference,
} from "./personal-prompt-record";

export { PERSONAL_PROMPT_PREFIX, type SavedPersonalPrompt, type SavedPersonalPromptReference } from "./personal-prompt-record";
const CHANGE_EVENT = "jfp:personal-prompts-changed";

export interface PersonalPromptLibrarySnapshot {
  entries: SavedPersonalPrompt[];
  unreadableCount: number;
  storageError: string | null;
  ready: boolean;
}

export class PersonalPromptLibraryError extends Error {
  constructor(public readonly code: "conflict" | "invalid" | "storage", message: string) {
    super(message);
    this.name = "PersonalPromptLibraryError";
  }
}

function storageFailure(action: string): PersonalPromptLibraryError {
  return new PersonalPromptLibraryError("storage", `Could not ${action} on this device. Browser storage may be unavailable or full. Download editable JSON to keep your prompt.`);
}

/** Read the current record when opening it, rather than trusting a list snapshot. */
export function getSavedPersonalPrompt(id: string): SavedPersonalPrompt {
  if (!z.string().uuid().safeParse(id).success) {
    throw new PersonalPromptLibraryError("invalid", "This personal prompt has an invalid identifier.");
  }
  try {
    const key = PERSONAL_PROMPT_PREFIX + id;
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      throw new PersonalPromptLibraryError("conflict", "This personal prompt was removed in another tab. Save a copy to keep your current edits.");
    }
    try { return parseSavedPersonalPromptRecord(key, raw); }
    catch {
      throw new PersonalPromptLibraryError("invalid", "This personal prompt could not be read. Its stored data has been left unchanged. Save a copy to keep your current edits.");
    }
  } catch (cause) {
    if (cause instanceof PersonalPromptLibraryError) throw cause;
    throw storageFailure("read this personal prompt");
  }
}

function validateReference(reference: unknown): SavedPersonalPromptReference {
  const result = referenceSchema.safeParse(reference);
  if (!result.success) {
    throw new PersonalPromptLibraryError("invalid", "The personal prompt reference is invalid. Save a copy to keep your current edits.");
  }
  return result.data;
}

function currentRevision(reference: SavedPersonalPromptReference): SavedPersonalPrompt {
  const current = getSavedPersonalPrompt(reference.id);
  if (current.revision !== reference.revision) {
    throw new PersonalPromptLibraryError("conflict", "This personal prompt changed in another tab. Reopen the latest version or save a copy to keep your edits.");
  }
  return current;
}

async function withEntryLock<T>(id: string, operation: () => T): Promise<T> {
  // Hold the lock across both the revision check and publication. The fallback
  // keeps those operations synchronous on browsers without Web Locks.
  const locks = window.navigator.locks;
  return locks ? locks.request(PERSONAL_PROMPT_PREFIX + id, operation) : operation();
}

/** Copies have independent storage identities even when their prompt IDs match. */
export async function savePersonalPrompt(
  definition: unknown,
  reference?: SavedPersonalPromptReference,
): Promise<SavedPersonalPrompt> {
  let prompt: SavedPersonalPrompt["prompt"];
  try { prompt = parsePersonalPromptDefinition(definition); }
  catch (cause) {
    throw new PersonalPromptLibraryError("invalid", cause instanceof Error ? cause.message : "Cannot save this personal prompt definition.");
  }
  // Capture the reference before waiting for a lock; callers may keep editing.
  const savedReference = reference === undefined ? undefined : validateReference(reference);
  try {
    const id = savedReference?.id ?? crypto.randomUUID();
    return await withEntryLock(id, () => {
      const storage = window.localStorage;
      const current = savedReference ? currentRevision(savedReference) : null;
      const key = PERSONAL_PROMPT_PREFIX + id;
      if (!savedReference && storage.getItem(key) !== null) {
        throw new PersonalPromptLibraryError("conflict", "A personal prompt with this identifier already exists. Please save again.");
      }
      const now = new Date().toISOString();
      const entry: SavedPersonalPrompt = {
        schemaVersion: 1, id, revision: crypto.randomUUID(),
        createdAt: current?.createdAt ?? now, updatedAt: now,
        prompt,
      };
      storage.setItem(key, JSON.stringify(entry));
      window.dispatchEvent(new Event(CHANGE_EVENT));
      return entry;
    });
  } catch (cause) {
    if (cause instanceof PersonalPromptLibraryError) throw cause;
    throw storageFailure("save this personal prompt");
  }
}

/** A stale remove action must not delete a newer revision. */
export async function removeSavedPersonalPrompt(reference: SavedPersonalPromptReference): Promise<void> {
  const savedReference = validateReference(reference);
  try {
    await withEntryLock(savedReference.id, () => {
      const current = currentRevision(savedReference);
      window.localStorage.removeItem(PERSONAL_PROMPT_PREFIX + current.id);
      window.dispatchEvent(new Event(CHANGE_EVENT));
    });
  } catch (cause) {
    if (cause instanceof PersonalPromptLibraryError) throw cause;
    throw storageFailure("remove this personal prompt");
  }
}

const emptySnapshot: PersonalPromptLibrarySnapshot = {
  entries: [], unreadableCount: 0, storageError: null, ready: false,
};
let snapshot = emptySnapshot;
const listeners = new Set<() => void>();

function readLibrary(): PersonalPromptLibrarySnapshot {
  try {
    const { storageUnavailable, ...data } = readSavedPersonalPromptRecords(window.localStorage);
    return { ...data, storageError: storageUnavailable ? storageFailure("read your personal prompt library").message : null, ready: true };
  } catch {
    return { entries: [], unreadableCount: 0, storageError: storageFailure("read your personal prompt library").message, ready: true };
  }
}

function refresh() {
  const next = readLibrary();
  if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function storageChanged(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(PERSONAL_PROMPT_PREFIX)) refresh();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", storageChanged);
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("focus", refresh);
    refresh();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    }
  };
}

export function usePersonalPromptLibrary(): PersonalPromptLibrarySnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => emptySnapshot);
}

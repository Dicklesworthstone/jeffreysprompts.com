"use client";

import { useSyncExternalStore } from "react";
import { z } from "zod";
import { shareWorkflowSchema } from "./share-links/share-content";
import {
  SAVED_WORKFLOW_PREFIX, savedWorkflowReferenceSchema as referenceSchema,
  parseSavedWorkflowRecord, readSavedWorkflowRecords,
  type SavedWorkflow, type SavedWorkflowReference,
} from "./workflow-library-record";

export { SAVED_WORKFLOW_PREFIX, type SavedWorkflow, type SavedWorkflowReference } from "./workflow-library-record";
const CHANGE_EVENT = "jfp:saved-workflows-changed";

interface WorkflowLibrarySnapshot {
  entries: SavedWorkflow[];
  unreadableCount: number;
  storageError: string | null;
  ready: boolean;
}

export class WorkflowLibraryError extends Error {
  constructor(public readonly code: "conflict" | "invalid" | "storage", message: string) {
    super(message);
    this.name = "WorkflowLibraryError";
  }
}

function parseRecord(key: string, raw: string): SavedWorkflow {
  try {
    return parseSavedWorkflowRecord(key, raw);
  } catch {
    throw new WorkflowLibraryError("invalid", "This saved workflow could not be read. Its stored data has been left unchanged. Save a copy to keep your current edits.");
  }
}

function storageFailure(action: string): WorkflowLibraryError {
  return new WorkflowLibraryError("storage", `Could not ${action} on this device. Browser storage may be unavailable or full. Download editable JSON to keep your workflow.`);
}

/** Read the latest entry when opening it; list snapshots may be older than another tab. */
export function getSavedWorkflow(id: string): SavedWorkflow {
  if (!z.string().uuid().safeParse(id).success) {
    throw new WorkflowLibraryError("invalid", "This saved workflow has an invalid identifier.");
  }
  try {
    const key = SAVED_WORKFLOW_PREFIX + id;
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      throw new WorkflowLibraryError("conflict", "This workflow was removed in another tab. Save a copy to keep your current edits.");
    }
    return parseRecord(key, raw);
  } catch (cause) {
    if (cause instanceof WorkflowLibraryError) throw cause;
    throw storageFailure("read this saved workflow");
  }
}

function currentRevision(reference: SavedWorkflowReference): SavedWorkflow {
  if (!referenceSchema.safeParse(reference).success) {
    throw new WorkflowLibraryError("invalid", "The saved workflow reference is invalid. Save a copy to keep your current edits.");
  }
  const current = getSavedWorkflow(reference.id);
  if (current.revision !== reference.revision) {
    throw new WorkflowLibraryError("conflict", "This workflow changed in another tab. Reopen the latest version or save a copy to keep your edits.");
  }
  return current;
}

async function withEntryLock<T>(id: string, operation: () => T): Promise<T> {
  // The lock covers the revision check AND write across tabs. The synchronous
  // fallback still checks the observed revision on browsers without Web Locks.
  const locks = window.navigator.locks;
  return locks ? locks.request(SAVED_WORKFLOW_PREFIX + id, operation) : operation();
}

/** A new entry gets its own key; an update must name the revision that was opened. */
export async function saveWorkflow(
  definition: unknown,
  reference?: SavedWorkflowReference,
): Promise<SavedWorkflow> {
  const parsed = shareWorkflowSchema.safeParse(definition);
  if (!parsed.success) {
    throw new WorkflowLibraryError("invalid", `Cannot save workflow: ${parsed.error.issues[0]?.message ?? "Invalid definition"}`);
  }
  const id = reference?.id ?? crypto.randomUUID();
  try {
    return await withEntryLock(id, () => {
      const storage = window.localStorage;
      const current = reference ? currentRevision(reference) : null;
      const key = SAVED_WORKFLOW_PREFIX + id;
      if (!reference && storage.getItem(key) !== null) {
        throw new WorkflowLibraryError("conflict", "A workflow with this identifier already exists. Please save again.");
      }
      const now = new Date().toISOString();
      const entry: SavedWorkflow = {
        schemaVersion: 1, id, revision: crypto.randomUUID(),
        createdAt: current?.createdAt ?? now, updatedAt: now,
        workflow: parsed.data,
      };
      storage.setItem(key, JSON.stringify(entry));
      window.dispatchEvent(new Event(CHANGE_EVENT));
      return entry;
    });
  } catch (cause) {
    if (cause instanceof WorkflowLibraryError) throw cause;
    throw storageFailure("save this workflow");
  }
}

/** A stale remove action must never delete someone else's newer edits. */
export async function removeSavedWorkflow(reference: SavedWorkflowReference): Promise<void> {
  try {
    await withEntryLock(reference.id, () => {
      const current = currentRevision(reference);
      window.localStorage.removeItem(SAVED_WORKFLOW_PREFIX + current.id);
      window.dispatchEvent(new Event(CHANGE_EVENT));
    });
  } catch (cause) {
    if (cause instanceof WorkflowLibraryError) throw cause;
    throw storageFailure("remove this saved workflow");
  }
}

const emptySnapshot: WorkflowLibrarySnapshot = {
  entries: [], unreadableCount: 0, storageError: null, ready: false,
};
let snapshot = emptySnapshot;
const listeners = new Set<() => void>();

function readLibrary(): WorkflowLibrarySnapshot {
  try {
    const { storageUnavailable, ...data } = readSavedWorkflowRecords(window.localStorage);
    return { ...data, storageError: storageUnavailable ? storageFailure("read your workflow library").message : null, ready: true };
  } catch {
    return { entries: [], unreadableCount: 0, storageError: storageFailure("read your workflow library").message, ready: true };
  }
}

function refresh() {
  const next = readLibrary();
  if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function storageChanged(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(SAVED_WORKFLOW_PREFIX)) refresh();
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

export function useWorkflowLibrary(): WorkflowLibrarySnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => emptySnapshot);
}

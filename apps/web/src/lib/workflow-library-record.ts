import { z } from "zod";
import { MAX_WORKFLOW_FILE_BYTES } from "@jeffreysprompts/core/prompts";
import { shareWorkflowSchema } from "./share-links/share-content";

export const SAVED_WORKFLOW_PREFIX = "jfp:saved-workflow:v1:";
const MAX_RECORD_BYTES = MAX_WORKFLOW_FILE_BYTES + 1024;

export const savedWorkflowReferenceSchema = z.object({ id: z.string().uuid(), revision: z.string().uuid() }).strict();
const savedWorkflowSchema = savedWorkflowReferenceSchema.extend({
  schemaVersion: z.literal(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  // Both readers accept only reusable definitions, never filled inputs or bodies.
  workflow: shareWorkflowSchema,
}).strict();

export type SavedWorkflowReference = z.infer<typeof savedWorkflowReferenceSchema>;
export type SavedWorkflow = z.infer<typeof savedWorkflowSchema>;

export function parseSavedWorkflowRecord(key: string, raw: string): SavedWorkflow {
  if (new TextEncoder().encode(raw).byteLength > MAX_RECORD_BYTES) throw new Error("Record too large");
  const entry = savedWorkflowSchema.parse(JSON.parse(raw));
  if (key !== SAVED_WORKFLOW_PREFIX + entry.id) throw new Error("Record ID mismatch");
  return entry;
}

/** Read only: damaged records and unknown versions remain untouched. */
export function readSavedWorkflowRecords(storage: Pick<Storage, "length" | "key" | "getItem">) {
  const entries: SavedWorkflow[] = [];
  let unreadableCount = 0;
  let storageUnavailable = false;
  try {
    // Snapshot keys first: another tab can add or remove an entry while reading.
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => !!key?.startsWith(SAVED_WORKFLOW_PREFIX));
    for (const key of keys) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      try { entries.push(parseSavedWorkflowRecord(key, raw)); }
      catch { unreadableCount++; }
    }
  } catch {
    storageUnavailable = true;
  }
  entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)
    || left.workflow.title.localeCompare(right.workflow.title) || left.id.localeCompare(right.id));
  return { entries, unreadableCount, storageUnavailable };
}

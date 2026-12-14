import { z } from "zod";
import { PromptSchema, PromptVariableSchema, PromptChangeSchema } from "@jeffreysprompts/core/prompts";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";

export const PERSONAL_PROMPT_PREFIX = "jfp:personal-prompt:v1:";
export const MAX_PERSONAL_PROMPT_BYTES = 256 * 1024;
const MAX_RECORD_BYTES = MAX_PERSONAL_PROMPT_BYTES + 1024;
const encoder = new TextEncoder();
const sizeMessage = "Personal prompt JSON must be 256 KiB or smaller.";

// Personal files contain authored definitions. Reject prepared values and other
// unknown fields rather than silently discarding them during an import.
const personalPromptSchema = PromptSchema.extend({
  variables: z.array(PromptVariableSchema.strict()).optional(),
  changelog: z.array(PromptChangeSchema.strict()).optional(),
}).strict().superRefine((prompt, context) => {
  const names = new Set<string>();
  for (const [index, variable] of (prompt.variables ?? []).entries()) {
    if (names.has(variable.name)) {
      context.addIssue({ code: "custom", path: ["variables", index, "name"], message: "Variable names must be unique." });
    }
    names.add(variable.name);
    if (variable.type !== "select") continue;
    const options = variable.options ?? [];
    if (!options.length || options.some((option) => !option.trim())) {
      context.addIssue({ code: "custom", path: ["variables", index, "options"], message: "Add at least one nonempty choice for this select input." });
    } else if (new Set(options).size !== options.length) {
      context.addIssue({ code: "custom", path: ["variables", index, "options"], message: "Each select choice must be unique." });
    }
    if (variable.default !== undefined && !options.includes(variable.default)) {
      context.addIssue({ code: "custom", path: ["variables", index, "default"], message: "The default must exactly match one of the select choices." });
    }
  }
  if (encoder.encode(JSON.stringify(prompt)).byteLength > MAX_PERSONAL_PROMPT_BYTES) {
    context.addIssue({ code: "custom", message: sizeMessage });
  }
});

/** Validate and copy a reusable prompt without normalizing authored text. */
export function parsePersonalPromptDefinition(value: unknown): Prompt {
  const parsed = personalPromptSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid personal prompt ${issue.path.join(".") || "definition"}: ${issue.message}`);
  }
  return parsed.data;
}

/** Check the wire size before parsing, including whitespace and UTF-8 text. */
export function parsePersonalPromptJson(text: string): Prompt {
  if (text.length > MAX_PERSONAL_PROMPT_BYTES || encoder.encode(text).byteLength > MAX_PERSONAL_PROMPT_BYTES) {
    throw new Error(sizeMessage);
  }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error("Personal prompt JSON could not be read. Choose an editable JSON prompt file."); }
  return parsePersonalPromptDefinition(value);
}

/** Prefer readable JSON; a compact file must still fit the same import limit. */
export function serializePersonalPrompt(value: unknown): string {
  const prompt = parsePersonalPromptDefinition(value);
  const pretty = JSON.stringify(prompt, null, 2) + "\n";
  return encoder.encode(pretty).byteLength <= MAX_PERSONAL_PROMPT_BYTES
    ? pretty : JSON.stringify(prompt);
}

export const savedPersonalPromptReferenceSchema = z.object({ id: z.string().uuid(), revision: z.string().uuid() }).strict();
const savedPersonalPromptSchema = savedPersonalPromptReferenceSchema.extend({
  schemaVersion: z.literal(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  prompt: personalPromptSchema,
}).strict();

export type SavedPersonalPromptReference = z.infer<typeof savedPersonalPromptReferenceSchema>;
export type SavedPersonalPrompt = z.infer<typeof savedPersonalPromptSchema>;

export function parseSavedPersonalPromptRecord(key: string, raw: string): SavedPersonalPrompt {
  if (raw.length > MAX_RECORD_BYTES || encoder.encode(raw).byteLength > MAX_RECORD_BYTES) {
    throw new Error("Personal prompt record is too large.");
  }
  const entry = savedPersonalPromptSchema.parse(JSON.parse(raw));
  if (key !== PERSONAL_PROMPT_PREFIX + entry.id) throw new Error("Personal prompt record ID mismatch.");
  return entry;
}

/** Read only: unreadable records and unknown versions are left untouched. */
export function readSavedPersonalPromptRecords(storage: Pick<Storage, "length" | "key" | "getItem">) {
  const entries: SavedPersonalPrompt[] = [];
  let unreadableCount = 0;
  let storageUnavailable = false;
  try {
    // Another tab may add or remove an entry while the snapshot is being read.
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => !!key?.startsWith(PERSONAL_PROMPT_PREFIX));
    for (const key of keys) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      try { entries.push(parseSavedPersonalPromptRecord(key, raw)); }
      catch { unreadableCount++; }
    }
  } catch {
    storageUnavailable = true;
  }
  entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)
    || left.prompt.title.localeCompare(right.prompt.title) || left.id.localeCompare(right.id));
  return { entries, unreadableCount, storageUnavailable };
}

/**
 * Notes Command
 *
 * Manage personal notes on prompts.
 * - jfp notes <prompt-id> - Show notes for a prompt
 * - jfp notes <prompt-id> --add 'text' - Add a note
 * - jfp notes <prompt-id> --delete <note-id> - Delete a note
 *
 * Notes are private to the authenticated user.
 */

import chalk from "chalk";
import { z } from "zod";
import { ApiClient, isAuthError, requiresPremium } from "../lib/api-client";
import { getAccessToken } from "../lib/credentials";
import { shouldOutputJson } from "../lib/utils";

export interface NotesOptions {
  add?: string;
  delete?: string;
  json?: boolean;
}

interface Note {
  id: string;
  prompt_id: string;
  content: string;
  created_at: string;
  updated_at: string;
}

const timestampSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const noteSchema = z.object({
  id: z.string().min(1),
  content: z.string(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
const notesResponseSchema = z.object({ promptId: z.string(), notes: z.array(noteSchema) });
const createdNoteSchema = noteSchema.extend({ promptId: z.string() });
const deletedNoteSchema = z.object({ deleted: z.literal(true), noteId: z.string() });

function normalizeNote(note: z.infer<typeof noteSchema>, promptId: string): Note {
  return {
    id: note.id,
    prompt_id: promptId,
    content: note.content,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
  };
}

function writeJson(payload: Record<string, unknown>): void {
  console.log(JSON.stringify(payload));
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  writeJson({ error: true, code, message, ...extra });
}

function fail(options: NotesOptions, code: string, message: string): never {
  if (shouldOutputJson(options)) writeJsonError(code, message);
  else console.error(chalk.red(message));
  process.exit(1);
}

/**
 * Notes command - view, add, or delete notes on prompts
 */
export async function notesCommand(
  promptId: string,
  options: NotesOptions = {},
  env = process.env
): Promise<void> {
  if (options.add !== undefined && options.delete !== undefined) {
    fail(options, "invalid_options", "Use either --add or --delete, not both.");
  }
  if (options.add !== undefined && !options.add.trim()) {
    fail(options, "empty_note", "Note content cannot be empty");
  }
  if (options.add !== undefined && options.add.trim().length > 10000) {
    fail(options, "invalid_note", "Note content cannot exceed 10000 characters");
  }
  if (options.delete !== undefined && !options.delete.trim()) {
    fail(options, "invalid_note_id", "A note ID is required for --delete");
  }
  if (!promptId.trim() || promptId === "." || promptId === "..") {
    fail(options, "invalid_prompt_id", "A prompt ID is required");
  }

  // Check authentication
  const token = await getAccessToken(env);
  if (!token) {
    if (shouldOutputJson(options)) {
      writeJsonError("not_authenticated", "You must be logged in to manage notes");
    } else {
      console.log(chalk.yellow("You must be logged in to manage notes"));
      console.log(chalk.dim("Run 'jfp login' to sign in"));
    }
    process.exit(1);
  }

  // The server owns prompt access. Requiring a local registry entry would make
  // notes on unsynced personal prompts, or previously removed prompts, unusable.
  const client = new ApiClient({ env });
  if (options.delete !== undefined) {
    return deleteNote(client, promptId, options.delete, options);
  }

  if (options.add !== undefined) {
    return addNote(client, promptId, options.add.trim(), options);
  }

  return listNotes(client, promptId, options);
}

/**
 * List notes for a prompt
 */
async function listNotes(client: ApiClient, promptId: string, options: NotesOptions): Promise<void> {
  const response = await client.get<unknown>(`/cli/notes/${encodeURIComponent(promptId)}`);

  if (!response.ok) {
    handleApiError(response, options);
    return;
  }

  const parsed = notesResponseSchema.safeParse(response.data);
  if (!parsed.success || parsed.data.promptId !== promptId) {
    fail(options, "invalid_response", "The notes response is invalid or belongs to a different prompt.");
  }
  const notes = parsed.data.notes.map((note) => normalizeNote(note, promptId));

  if (shouldOutputJson(options)) {
    writeJson({
      prompt_id: promptId,
      notes,
      count: notes.length,
    });
    return;
  }

  // Human-readable output
  if (notes.length === 0) {
    console.log(chalk.dim(`No notes for prompt: ${promptId}`));
    console.log(chalk.dim("\nAdd a note with: jfp notes " + promptId + " --add 'Your note here'"));
    return;
  }

  console.log(chalk.bold(`Notes for ${promptId}`) + chalk.dim(` (${notes.length})`));
  console.log();

  for (const note of notes) {
    const createdDate = new Date(note.created_at).toLocaleDateString();
    console.log(chalk.cyan(`[${note.id}]`) + " " + chalk.dim(createdDate));
    console.log("  " + note.content);
    console.log();
  }

  console.log(chalk.dim("Delete a note with: jfp notes " + promptId + " --delete <note-id>"));
}

/**
 * Add a note to a prompt
 */
async function addNote(client: ApiClient, promptId: string, content: string, options: NotesOptions): Promise<void> {
  const response = await client.post<unknown>(`/cli/notes/${encodeURIComponent(promptId)}`, {
    content,
  });

  if (!response.ok) {
    handleApiError(response, options);
    return;
  }

  const parsed = createdNoteSchema.safeParse(response.data);
  if (!parsed.success || parsed.data.promptId !== promptId) {
    fail(options, "invalid_response", "The created-note response is invalid or belongs to a different prompt.");
  }
  const note = normalizeNote(parsed.data, promptId);

  if (shouldOutputJson(options)) {
    writeJson({
      added: true,
      prompt_id: promptId,
      note,
    });
    return;
  }

  console.log(chalk.green("✓") + " Note added to " + chalk.bold(promptId));
  console.log(chalk.dim("  ID: " + note.id));
  console.log(chalk.dim("  Content: " + note.content.substring(0, 50) + (note.content.length > 50 ? "..." : "")));
}

/**
 * Delete a note
 */
async function deleteNote(client: ApiClient, promptId: string, noteId: string, options: NotesOptions): Promise<void> {
  const response = await client.delete<unknown>(`/cli/notes/${encodeURIComponent(promptId)}`, {
    body: JSON.stringify({ noteId }),
  });

  if (!response.ok) {
    handleApiError(response, options);
    return;
  }

  const parsed = deletedNoteSchema.safeParse(response.data);
  if (!parsed.success || parsed.data.noteId !== noteId) {
    fail(options, "invalid_response", "The server did not confirm deletion of the requested note.");
  }

  if (shouldOutputJson(options)) {
    writeJson({
      deleted: true,
      prompt_id: promptId,
      note_id: noteId,
    });
    return;
  }

  console.log(chalk.green("✓") + " Note deleted: " + chalk.dim(noteId));
}

/**
 * Handle API errors with appropriate messaging
 */
function handleApiError(response: { ok: boolean; status: number; error?: string }, options: NotesOptions): void {
  if (isAuthError(response)) {
    if (shouldOutputJson(options)) {
      writeJsonError("authentication_required", "Session expired. Please run 'jfp login' to sign in again.");
    } else {
      console.log(chalk.yellow("Session expired. Please run 'jfp login' to sign in again."));
    }
    process.exit(1);
  }

  if (requiresPremium(response)) {
    if (shouldOutputJson(options)) {
      writeJsonError("premium_required", "Notes require a Premium subscription");
    } else {
      console.log(chalk.yellow("Notes require a Premium subscription"));
      console.log(chalk.dim("Upgrade at https://pro.jeffreysprompts.com/pricing"));
    }
    process.exit(1);
  }

  if (response.status === 404) {
    fail(options, "not_found", response.error || "Prompt or note not found");
  }

  // Generic error
  if (shouldOutputJson(options)) {
    writeJsonError("api_error", response.error || "An error occurred", {
      status: response.status,
    });
  } else {
    console.log(chalk.red("Error: " + (response.error || "An error occurred")));
  }
  process.exit(1);
}

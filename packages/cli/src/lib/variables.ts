/**
 * Shared variable handling utilities for CLI commands
 * Used by render and copy commands for variable parsing and prompting
 */

import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from "fs";
import { input, select, editor } from "@inquirer/prompts";
import type { Prompt, PromptVariable } from "@jeffreysprompts/core/prompts/types";
import { getDynamicDefaults } from "@jeffreysprompts/core/template";

// Max file size for 'file' type variables (100KB)
export const MAX_FILE_VAR_SIZE = 102400;

/**
 * Parse --VAR=value args from raw argv (since cac doesn't handle dynamic flags well)
 * Matches variable names used by prompts, including letters, numbers, and underscores.
 */
export function parseVariables(args: string[]): Record<string, string> {
  const vars: Record<string, string> = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    // Match --VAR=value format
    const match = arg.match(/^--([a-zA-Z0-9_]+)=([\s\S]*)$/);
    if (match) {
      vars[match[1]] = match[2];
      continue;
    }
  }
  return vars;
}

const TEMPLATE_OPTIONS = new Set(["context", "stdin", "fill", "json", "raw", "help", "version"]);

/**
 * Resolve explicit variables and authored defaults before processing file values.
 * Dynamic defaults are a fallback; they must not replace a prompt's own default.
 * Interactive editors supply raw value maps, preserving file paths until use.
 */
export function resolveCliTemplate(
  prompt: Prompt,
  args: string[] | Record<string, string> = process.argv,
  cwd = process.cwd()
): { prompt: Prompt; variables: Record<string, string> } {
  const values: Record<string, string> = Object.assign(Object.create(null), getDynamicDefaults(cwd));
  for (const variable of prompt.variables ?? []) {
    if (variable.default !== undefined) values[variable.name] = variable.default;
  }
  const fromArgv = Array.isArray(args);
  const provided = fromArgv ? parseVariables(args) : args;
  for (const [name, value] of Object.entries(provided)) {
    if (fromArgv && TEMPLATE_OPTIONS.has(name)) continue;
    const definition = prompt.variables?.find((variable) => variable.name === name);
    if (!fromArgv || value !== "" || definition?.default === undefined) values[name] = value;
  }
  const variables: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(values)) {
    variables[name] = processVariableValue(
      value,
      prompt.variables?.find((variable) => variable.name === name)
    );
  }
  return {
    // Defaults have already been resolved and file defaults have become content.
    // Removing them prevents empty files from reverting to their path strings.
    prompt: {
      ...prompt,
      variables: prompt.variables?.map((variable) => ({ ...variable, default: undefined })),
    },
    variables,
  };
}

/** Decode a bounded UTF-8 prefix without fabricating a partial final character. */
export function truncateUtf8(input: Uint8Array, maxBytes: number): {
  text: string;
  bytes: number;
  truncated: boolean;
} {
  const truncated = input.byteLength > maxBytes;
  const prefix = input.subarray(0, maxBytes);
  // Streaming decoding leaves an incomplete final code point buffered. Only do
  // that when truncating; an actual malformed file must keep its replacement text.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(prefix, { stream: truncated });
  return { text, bytes: Buffer.byteLength(text, "utf-8"), truncated };
}

/**
 * Read file contents with size capping for 'file' type variables
 * @throws Error if file doesn't exist or is not a file
 */
export function readFileVariable(path: string, varName: string): string {
  if (!existsSync(path)) {
    throw new Error(`File not found for variable ${varName}: ${path}`);
  }

  const stats = statSync(path);
  if (!stats.isFile()) {
    throw new Error(`Path is not a file for variable ${varName}: ${path}`);
  }

  if (stats.size > MAX_FILE_VAR_SIZE) {
    // Read only the bytes we need - prevents memory exhaustion from large files
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(MAX_FILE_VAR_SIZE + 1);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
      const { text: content } = truncateUtf8(buffer.subarray(0, bytesRead), MAX_FILE_VAR_SIZE);
      return content + `\n\n[File truncated to ${MAX_FILE_VAR_SIZE} bytes from ${stats.size} bytes]`;
    } finally {
      closeSync(fd);
    }
  }

  return readFileSync(path, "utf-8");
}

/**
 * Prompt user interactively for a variable value
 */
export async function promptForVariable(
  variable: PromptVariable,
  currentValue?: string,
  options: { readFileContents?: boolean; output?: NodeJS.WritableStream } = {}
): Promise<string> {
  const defaultVal = currentValue ?? variable.default;
  const context = options.output ? { output: options.output } : undefined;

  switch (variable.type) {
    case "select":
      if (!variable.options?.length) {
        // Fall back to text input if no options
        return input({
          message: `${variable.label}${variable.description ? ` (${variable.description})` : ""}:`,
          default: defaultVal,
        }, context);
      }
      return select({
        message: `${variable.label}${variable.description ? ` (${variable.description})` : ""}:`,
        choices: variable.options.map((opt) => ({ value: opt, name: opt })),
        default: defaultVal,
      }, context);

    case "multiline":
      if (options.output && options.output !== process.stdout) {
        // The external editor always inherits stdout, even when Inquirer's UI
        // is redirected. Read lines here to keep a raw prompt pipe untouched.
        const lines: string[] = [];
        for (;;) {
          const message = lines.length
            ? `${variable.label} (line ${lines.length + 1})`
            : `${variable.label} (one line at a time; . finishes/keeps default, .. inserts a dot)`;
          const line = await input({ message }, context);
          if (line === ".") return lines.length ? lines.join("\n") : defaultVal ?? "";
          lines.push(line === ".." ? "." : line);
        }
      }
      return editor({
        message: `${variable.label}${variable.description ? ` (${variable.description})` : ""}:`,
        default: defaultVal,
      }, context);

    case "file":
      const filePath = await input({
        message: `${variable.label} (file path)${variable.description ? ` - ${variable.description}` : ""}:`,
        default: defaultVal,
        validate: (val) => {
          if (!val.trim()) return variable.required ? "File path is required" : true;
          if (!existsSync(val)) return `File not found: ${val}`;
          return true;
        },
      }, context);
      if (!filePath.trim()) return "";
      // Interactive editors keep the chosen path so later actions can re-read
      // the file and never confuse its contents with a filename.
      return options.readFileContents === false ? filePath : readFileVariable(filePath, variable.name);

    case "path":
      return input({
        message: `${variable.label} (path)${variable.description ? ` - ${variable.description}` : ""}:`,
        default: defaultVal,
        validate: (val) => {
          if (!val.trim() && variable.required) return "Path is required";
          return true;
        },
      }, context);

    case "text":
    default:
      return input({
        message: `${variable.label}${variable.description ? ` (${variable.description})` : ""}:`,
        default: defaultVal,
      }, context);
  }
}

/**
 * Process variable values, handling special types like 'file' and 'path'
 * For CLI-provided values (--VAR=value flags)
 * @throws Error if file type variable points to non-existent file
 */
export function processVariableValue(
  value: string,
  variable: PromptVariable | undefined
): string {
  if (!variable) return value;

  // For 'file' type passed via CLI flag, read the file contents
  // readFileVariable will throw if file doesn't exist
  if (variable.type === "file" && value) {
    return readFileVariable(value, variable.name);
  }

  // For 'path' type, just pass through the raw value
  return value;
}

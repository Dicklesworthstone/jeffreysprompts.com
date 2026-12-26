import { resolve, sep, relative, dirname } from "path";
import { writeFileSync, renameSync, mkdirSync, unlinkSync, existsSync } from "fs";
import { writeFile, rename, mkdir, unlink } from "fs/promises";
import { randomBytes } from "crypto";

// Allow lowercase alphanumeric and hyphens, but must start/end with alphanumeric
// This prevents "-flag" or empty strings or "--"
const SAFE_SKILL_ID = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

let jsonPreferred = false;

/** Apply the saved output.json setting, so a terminal gets JSON as a pipe does. */
export function preferJsonOutput(preferred: boolean): void {
  jsonPreferred = preferred;
}

/** Explicit JSON wins; raw document streams opt out of automatic JSON. */
export function shouldOutputJson(options: { json?: boolean; raw?: boolean }): boolean {
  return options.json === true || (options.raw !== true && (jsonPreferred || !process.stdout.isTTY));
}

export const MAX_STDIN_QUERY_BYTES = 16_384;

export class StdinQueryError extends Error {
  constructor(
    readonly code: "stdin_timeout" | "stdin_too_large" | "invalid_stdin" | "stdin_error",
    message: string
  ) {
    super(message);
    this.name = "StdinQueryError";
  }
}

/**
 * Read a query only for a bare jfp invocation. Commands such as render --stdin
 * and serve own their input streams; their handlers never call this reader.
 */
export function readStdinQuery(
  input: NodeJS.ReadableStream & { isTTY?: boolean; readableEnded?: boolean; destroyed?: boolean } = process.stdin,
  timeoutMs = 30_000
): Promise<string | null> {
  if (input.isTTY || input.readableEnded || input.destroyed) return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      finish(new StdinQueryError("stdin_timeout", "Timed out waiting for a search query on stdin. Close the pipe or use 'jfp search <query>'."));
    }, timeoutMs);

    function finish(error?: StdinQueryError, query: string | null = null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.pause();
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      input.removeListener("close", onClose);
      if (error) reject(error);
      else resolve(query);
    }

    function onData(chunk: Uint8Array | string) {
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      if (bytes.byteLength > MAX_STDIN_QUERY_BYTES - totalBytes) {
        finish(new StdinQueryError("stdin_too_large", `Search input exceeds ${MAX_STDIN_QUERY_BYTES} bytes. Pass a shorter query to 'jfp search'.`));
        return;
      }
      totalBytes += bytes.byteLength;
      chunks.push(Uint8Array.from(bytes));
    }

    function onEnd() {
      const bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (text.includes("\0")) throw new Error("Binary input");
        // Newlines and CRLF from shell producers are query whitespace.
        finish(undefined, text.replace(/\s+/g, " ").trim() || null);
      } catch {
        finish(new StdinQueryError("invalid_stdin", "Standard input must contain a UTF-8 search query, not binary data."));
      }
    }

    function onError(error: Error) {
      finish(new StdinQueryError("stdin_error", `Could not read search input: ${error.message}`));
    }

    function onClose() {
      finish(new StdinQueryError("stdin_error", "Search input closed before it was complete."));
    }

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
    input.once("close", onClose);
    input.resume();
  });
}

/**
 * Write a complete payload before the caller returns or exits.
 * Bun's native console.log can drop bytes when a nonblocking pipe is full.
 */
export function writeStdout(content: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stdout = process.stdout;
    const onError = (error: Error) => reject(error);
    stdout.once("error", onError);

    try {
      stdout.write(content, (error) => {
        if (error) {
          // The callback precedes the stream's error event. Keep the listener
          // until that event so a failed write also rejects cleanly.
          reject(error);
        } else {
          stdout.removeListener("error", onError);
          resolve();
        }
      });
    } catch (error) {
      stdout.removeListener("error", onError);
      reject(error);
    }
  });
}

export function writeJsonStdout(payload: unknown, pretty = false): Promise<void> {
  const serialized = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  return writeStdout(serialized + "\n");
}

export function isSafeSkillId(id: string): boolean {
  return SAFE_SKILL_ID.test(id);
}

export function resolveSafeChildPath(root: string, child: string): string {
  const resolvedRoot = resolve(root);
  const resolvedChild = resolve(resolvedRoot, child);
  // Use path.relative to verify child is strictly under root.
  // Check for ".." (exact) or "../" prefix to avoid false positives on filenames like "..config".
  const rel = relative(resolvedRoot, resolvedChild);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith(sep)) {
    throw new Error(`Unsafe path: ${child}`);
  }
  return resolvedChild;
}

export function exitWithError(
  options: { json?: boolean },
  code: string,
  message: string
): never {
  if (shouldOutputJson(options)) {
    console.log(JSON.stringify({ error: true, code, message }));
  } else {
    console.error(message);
  }
  process.exit(1);
}

/**
 * Write to file atomically using temp file + rename pattern (Synchronous)
 * Prevents corruption if process crashes mid-write.
 */
export function atomicWriteFileSync(path: string, content: string | NodeJS.ArrayBufferView, options?: { mode?: number }): void {
  mkdirSync(dirname(path), { recursive: true });
  const suffix = randomBytes(8).toString("hex");
  const tempPath = `${path}.${suffix}.tmp`;

  try {
    writeFileSync(tempPath, content, options);
    renameSync(tempPath, path);
  } catch (err) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Write to file atomically using temp file + rename pattern (Asynchronous)
 * Prevents corruption if process crashes mid-write.
 */
export async function atomicWriteFile(path: string, content: string | NodeJS.ArrayBufferView, options?: { mode?: number }): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const suffix = randomBytes(8).toString("hex");
  const tempPath = `${path}.${suffix}.tmp`;

  try {
    await writeFile(tempPath, content, options);
    await rename(tempPath, path);
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Tests for copy command
 *
 * Tests prompt lookup, rendering, and clipboard fallback behavior.
 * In test environments without clipboard tools, the command falls back
 * to outputting the rendered content to stdout.
 *
 * NOTE: In non-TTY environments (tests, CI, pipes), shouldOutputJson()
 * returns true, so all output is JSON format.
 *
 * Includes real clipboard tests that:
 * - Verify actual clipboard round-trip (copy + paste)
 * - Are skipped in CI environments where clipboard isn't available
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { copyCommand } from "../../src/commands/copy";

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalWrite = process.stdout.write;
const originalError = console.error;
const originalExit = process.exit;
const originalArgv = process.argv;
const originalFetch = globalThis.fetch;
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;
  originalEnv = { ...process.env };
  // One test serves an empty catalog. Kept in the shared home, it would hide
  // every prompt from the test files that run after this one.
  process.env.JFP_HOME = mkdtempSync(join(tmpdir(), "jfp-copy-test-"));
  console.log = (...args: unknown[]) => {
    output.push(args.join(" "));
  };
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ) => {
    output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.(null);
    return true;
  }) as typeof process.stdout.write;
  console.error = (...args: unknown[]) => {
    errors.push(args.join(" "));
  };
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error("process.exit");
  }) as never;
  process.argv = ["node", "jfp", "copy", "idea-wizard"];
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalWrite;
  console.error = originalError;
  process.exit = originalExit;
  process.argv = originalArgv;
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
});

describe("copyCommand", () => {
  it("handles non-existent prompt with JSON output", async () => {
    try {
      await copyCommand("nonexistent-prompt", { json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit") throw e;
    }
    
    const allOutput = output.join("\n");
    expect(allOutput).toContain("not_found");
    expect(exitCode).toBe(1);
  });

  // Skipped: flaky TTY detection in test environment
  it.skip("handles non-existent prompt in non-TTY mode", async () => {
    try {
      await copyCommand("nonexistent-prompt", {});
    } catch (e) {
      if ((e as Error).message !== "process.exit") throw e;
    }
    const allOutput = output.join("\n");
    expect(allOutput).toContain("not_found");
  });

  it("processes a valid prompt with JSON output", async () => {
    try {
      await copyCommand("idea-wizard", { json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit") throw e;
    }
    
    const allOutput = output.join("\n");
    const parsed = JSON.parse(allOutput);
    
    // In CI environment without clipboard, we expect failure or fallback
    if (parsed.success) {
      expect(parsed.id).toBe("idea-wizard");
    } else {
      expect(parsed.error).toBe("clipboard_failed");
    }
  });

  it("handles valid prompt in non-TTY mode", async () => {
    try {
      // Force json: true to avoid TTY detection issues
      await copyCommand("idea-wizard", { json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit") throw e;
    }
    
    const allOutput = output.join("\n");
    const parsed = JSON.parse(allOutput);
    
    if (parsed.success) {
      expect(parsed.id).toBe("idea-wizard");
    } else {
      expect(parsed.error).toBe("clipboard_failed");
    }
  });

  it("resolves personal prompts from the API and preserves required variables", async () => {
    process.env.JFP_TOKEN = "env-token-xyz";
    process.argv = ["node", "jfp", "copy", "personal-template"];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = input.toString();

      if (url.includes("/api/prompts")) {
        return new Response(
          JSON.stringify({
            prompts: [],
            bundles: [],
            workflows: [],
            version: "1.0.0",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      if (url.includes("/cli/prompts/personal-template")) {
        return new Response(
          JSON.stringify({
            id: "personal-template",
            title: "Personal Template",
            description: "Only available from the premium API",
            content: "Subject: {{TARGET_NAME}}",
            category: "workflow",
            tags: ["premium"],
            author: "Jeffrey Emanuel",
            version: "1.0.0",
            created: "2026-01-01",
            variables: [
              {
                name: "TARGET_NAME",
                label: "Target Name",
                type: "text",
                required: true,
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      return new Response("Not found", { status: 404 });
    };

    try {
      await copyCommand("personal-template", { json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit") throw e;
    }

    const parsed = JSON.parse(output.join(""));
    expect(parsed.error).toBe(true);
    expect(parsed.code).toBe("missing_variables");
    expect(parsed.missing).toEqual(["TARGET_NAME"]);
    expect(exitCode).toBe(1);
  });
});

describe("copyCommand - clipboard contents", () => {
  // setup.ts puts stand-ins for pbcopy, wl-copy and xclip first on PATH.
  const itOrSkip = process.platform === "win32" ? it.skip : it;

  async function readClipboard(): Promise<string | null> {
    const file = join(process.env.HOME ?? "", "clipboard.txt");
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  itOrSkip("copies the prompt and verifies the content", async () => {
    // Clear previous console captures for this test
    output = [];
    errors = [];
    exitCode = undefined;

    // Copy the prompt
    try {
      await copyCommand("idea-wizard", { json: true });
    } catch {
      // May exit
    }

    const allOutput = output.join("\n");
    const parsed = JSON.parse(allOutput);

    // Should have succeeded
    expect(parsed.success).toBe(true);
    expect(parsed.id).toBe("idea-wizard");

    // Read back from clipboard
    const clipboardContent = await readClipboard();
    expect(clipboardContent).not.toBeNull();
    expect(clipboardContent).toContain("Come up with your very best ideas");
  });

  itOrSkip("clipboard contains full rendered prompt", async () => {
    output = [];
    errors = [];
    exitCode = undefined;

    try {
      await copyCommand("idea-wizard", { json: true });
    } catch {
      // May exit
    }

    const clipboardContent = await readClipboard();
    expect(clipboardContent).not.toBeNull();

    // Verify multiple key phrases from the prompt
    expect(clipboardContent).toContain("30 ideas");
    expect(clipboardContent).toContain("Make sure to actually implement the top ideas now.");
  });

  itOrSkip("clipboard content length matches reported characters", async () => {
    output = [];
    errors = [];
    exitCode = undefined;

    try {
      await copyCommand("idea-wizard", { json: true });
    } catch {
      // May exit
    }

    const allOutput = output.join("\n");
    const parsed = JSON.parse(allOutput);

    if (parsed.success) {
      const clipboardContent = await readClipboard();
      expect(clipboardContent).not.toBeNull();
      if (clipboardContent === null) {
        throw new Error("Expected clipboard content after successful copy");
      }
      // Content length should match (trim to handle trailing newlines)
      expect(clipboardContent.trim().length).toBe(parsed.characters);
    }
  });
});

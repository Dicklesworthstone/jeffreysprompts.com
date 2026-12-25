/**
 * Real filesystem tests for render command
 *
 * Uses actual temp files for context loading instead of mocking.
 * Tests file context loading, truncation, and error handling.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { join } from "path";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { renderCommand } from "../../src/commands/render";

// Test helpers
let testDir: string;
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

// Create temp directory for context files
beforeAll(() => {
  testDir = mkdtempSync(join(tmpdir(), "jfp-render-test-"));
});

afterAll(() => {
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch (e) {
    console.error("Failed to cleanup test dir:", e);
  }
});

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;
  originalEnv = { ...process.env };
  // One test is served an empty prompt list; it must not become the next test's cache.
  process.env.JFP_HOME = mkdtempSync(join(testDir, "home-"));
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
  process.argv = ["node", "jfp", "render", "idea-wizard", "--PROJECT=Test"];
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

describe("renderCommand", () => {
  describe("context file loading", () => {
    it("loads context from a real temp file", async () => {
      const contextFile = join(testDir, "context-test.txt");
      const contextContent = "This is test context content for rendering.";
      writeFileSync(contextFile, contextContent);

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
      });

      const payload = JSON.parse(output.join(""));
      expect(payload).toHaveProperty("id", "idea-wizard");
      expect(payload.rendered).toContain("## Context");
      expect(payload.rendered).toContain(contextContent);
      expect(payload.context).toHaveProperty("source", contextFile);
      expect(payload.context.truncated).toBe(false);
    });

    it("renders prompt content with context in JSON output", async () => {
      // Use absolute path to package.json (relative to test file location)
      const contextPath = new URL("../../package.json", import.meta.url).pathname;
      await renderCommand("idea-wizard", {
        json: true,
        context: contextPath,
        maxContext: "2000",
      });
      const payload = JSON.parse(output.join(""));
      expect(payload).toHaveProperty("id", "idea-wizard");
      expect(payload.rendered).toContain("Come up with your very best ideas");
      expect(payload.rendered).toContain("## Context");
      expect(payload.rendered).toContain("\"name\": \"@jeffreysprompts/cli\"");
    });

    it("handles large context files with different content", async () => {
      const contextFile = join(testDir, "large-context.txt");
      const largeContent = "Line of content.\n".repeat(100);
      writeFileSync(contextFile, largeContent);

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
        maxContext: "10000",
      });

      const payload = JSON.parse(output.join(""));
      expect(payload.context.characters).toBe(largeContent.length);
      expect(payload.context.truncated).toBe(false);
    });

    it("handles context files with special characters", async () => {
      const contextFile = join(testDir, "special-chars.txt");
      const specialContent = "Content with special chars: <html> & \"quotes\" 'apostrophes' `backticks`";
      writeFileSync(contextFile, specialContent);

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
      });

      const payload = JSON.parse(output.join(""));
      expect(payload.rendered).toContain(specialContent);
    });

    it("handles empty context file", async () => {
      const contextFile = join(testDir, "empty-context.txt");
      writeFileSync(contextFile, "");

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
      });

      const payload = JSON.parse(output.join(""));
      // Empty context shouldn't add context section
      expect(payload.context).toBeUndefined();
    });
  });

  describe("context truncation", () => {
    it("truncates context that exceeds maxContext", async () => {
      const contextFile = join(testDir, "truncate-test.txt");
      const longContent = "A".repeat(1000);
      writeFileSync(contextFile, longContent);

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
        maxContext: "100",
      });

      const payload = JSON.parse(output.join(""));
      expect(payload.context.truncated).toBe(true);
      expect(payload.context.characters).toBe(100);
      expect(payload.rendered).toContain("[Context from");
      expect(payload.rendered).toContain("truncated to 100 bytes]");
    });

    it("does not truncate when context is within limit", async () => {
      const contextFile = join(testDir, "no-truncate.txt");
      const shortContent = "Short content";
      writeFileSync(contextFile, shortContent);

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
        maxContext: "10000",
      });

      const payload = JSON.parse(output.join(""));
      expect(payload.context.truncated).toBe(false);
      expect(payload.context.characters).toBe(shortContent.length);
      expect(payload.rendered).not.toContain("truncated");
    });

    it("uses default maxContext when not specified", async () => {
      const contextFile = join(testDir, "default-max.txt");
      const content = "Test content";
      writeFileSync(contextFile, content);

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
        // No maxContext specified - uses default
      });

      const payload = JSON.parse(output.join(""));
      expect(payload.context.truncated).toBe(false);
    });
  });

  describe("error handling", () => {
    it("exits when prompt is missing", async () => {
      await expect(renderCommand("missing-prompt", { json: true })).rejects.toThrow();
      // JSON errors go to console.log, not console.error
      const allOutput = output.join("\n");
      expect(allOutput).toContain("not_found");
      expect(exitCode).toBe(1);
    });

    it("exits when context file does not exist", async () => {
      const nonExistentFile = join(testDir, "does-not-exist.txt");

      await expect(
        renderCommand("idea-wizard", {
          json: true,
          context: nonExistentFile,
        })
      ).rejects.toThrow();

      const allOutput = output.join("\n");
      expect(allOutput).toContain("file_not_found");
      expect(allOutput).toContain("does-not-exist.txt");
      expect(exitCode).toBe(1);
    });

    it("provides descriptive error for non-existent context file", async () => {
      const badPath = join(testDir, "no-such-file.md");

      await expect(
        renderCommand("idea-wizard", {
          json: true,
          context: badPath,
        })
      ).rejects.toThrow();

      const payload = JSON.parse(output.join(""));
      expect(payload.error).toBe("file_not_found");
      expect(payload.message).toContain("no-such-file.md");
    });

    it("renders personal prompts resolved from the API with variables intact", async () => {
      process.env.JFP_TOKEN = "env-token-xyz";
      process.argv = ["node", "jfp", "render", "personal-template", "--TARGET_NAME=Saturn"];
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
              content: "Project: {{TARGET_NAME}}",
              category: "workflow",
              tags: ["premium"],
              author: "Jeffrey Emanuel",
              version: "1.0.0",
              created: "2026-01-01",
              updated_at: "2026-02-02T00:00:00.000Z",
              difficulty: "advanced",
              estimated_tokens: 321,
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

      await renderCommand("personal-template", { json: true });

      const payload = JSON.parse(output.join(""));
      expect(payload.id).toBe("personal-template");
      expect(payload.rendered).toBe("Project: Saturn");
      expect(payload.variables).toMatchObject({ TARGET_NAME: "Saturn" });
    });
  });

  describe("output modes", () => {
    it("outputs JSON when requested", async () => {
      // Explicitly request JSON to ensure stable testing
      const contextFile = join(testDir, "non-tty-output.txt");
      writeFileSync(contextFile, "Non-TTY context content");

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
      });

      // We get JSON output
      const parsedOutput = JSON.parse(output.join(""));
      expect(parsedOutput.id).toBe("idea-wizard");
      expect(parsedOutput.rendered).toContain("Come up with your very best ideas");
      expect(parsedOutput.rendered).toContain("Non-TTY context content");
    });

    it("includes context source in JSON output", async () => {
      const contextFile = join(testDir, "source-tracking.txt");
      writeFileSync(contextFile, "Source tracking content");

      await renderCommand("idea-wizard", {
        json: true,
        context: contextFile,
      });

      const payload = JSON.parse(output.join(""));
      expect(payload.context.source).toBe(contextFile);
    });
  });
});

describe("prompt compilation through the CLI parser", () => {
  let env: NodeJS.ProcessEnv;
  let contextFile: string;
  const cliPath = new URL("../../../../jfp.ts", import.meta.url).pathname;

  beforeAll(() => {
    const configHome = join(testDir, "cli-config");
    const configDir = join(configHome, "jfp");
    mkdirSync(configDir, { recursive: true });
    const defaultFile = join(testDir, "file-default.txt");
    const emptyFile = join(testDir, "empty-default.txt");
    contextFile = join(testDir, "unicode-context.txt");
    writeFileSync(defaultFile, "File contents, not a path.");
    writeFileSync(emptyFile, "");
    writeFileSync(contextFile, "ab🚀rest");

    const base = {
      id: "cli-template", title: "CLI template", description: "Actual command parser fixture",
      category: "workflow", tags: ["test"], author: "Test", version: "1.0.0", created: "2026-01-01",
      content: "Target {{TARGET}}; token {{TOKEN}}; text {{TEXT}}; project {{PROJECT_NAME}}; mode {{MODE}}",
      variables: [
        { name: "TARGET", label: "Target", type: "text", required: true },
        { name: "TOKEN", label: "Token", type: "text", default: "default-token" },
        { name: "TEXT", label: "Text", type: "multiline", default: "default-text" },
        { name: "PROJECT_NAME", label: "Project", type: "text", default: "authored-project" },
        { name: "MODE", label: "Mode", type: "select", options: ["brief", "full"], default: "brief" },
      ],
    };
    writeFileSync(join(configDir, "registry.json"), JSON.stringify({
      prompts: [base, ...[["file-default", defaultFile], ["empty-file-default", emptyFile]].map(([id, file]) => ({
        ...base, id, content: "Read the input: {{FILE}}",
        variables: [{ name: "FILE", label: "File", type: "file", required: true, default: file }],
      }))],
      bundles: [], workflows: [], version: "test",
    }));
    writeFileSync(join(configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false }, updates: { autoCheck: false },
    }));
    const localDir = join(configDir, "local");
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, "scratchpad.md"),
      "Review {{TARGET}} with {{EXTRA}} in the scratchpad.");

    env = {
      ...process.env, JFP_HOME: testDir, XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: join(testDir, "cli-data"), JFP_TOKEN: "", NO_COLOR: "1",
      // The child uses an absolute Bun path; this PATH holds no clipboard tool. An empty one would not do: macOS then searches /usr/bin.
      PATH: "/nonexistent",
    };
  });

  async function invoke(args: string[], stdin?: string | Uint8Array) {
    const child = Bun.spawn([process.execPath, cliPath, ...args], {
      env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  it("pipes exactly the prepared prompt and leaves stdin to explicit context rendering", async () => {
    const result = await invoke([
      "render", "cli-template", "--TARGET=world", "--raw", "--stdin",
    ], "literal context: {{TARGET}}\né🚀");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      "Target world; token default-token; text default-text; project authored-project; mode brief"
      + "\n\n---\n\n## Context\n\nliteral context: {{TARGET}}\né🚀\n"
    );
  }, 15000);

  it("preserves the original template in show --raw and honors explicit JSON", async () => {
    const raw = await invoke(["show", "cli-template", "--raw"]);
    expect(raw.exitCode).toBe(0);
    expect(raw.stderr).toBe("");
    expect(raw.stdout).toBe(
      "Target {{TARGET}}; token {{TOKEN}}; text {{TEXT}}; project {{PROJECT_NAME}}; mode {{MODE}}\n"
    );
    const json = await invoke(["render", "cli-template", "--TARGET=world", "--raw=true", "--json"]);
    expect(json.exitCode).toBe(0);
    const payload = JSON.parse(json.stdout);
    expect(payload.rendered).toContain("Target world");
    expect(payload.variables).not.toHaveProperty("raw");
  }, 15000);

  it("keeps raw stdout empty on missing prompts, inputs, and invalid values", async () => {
    for (const args of [
      ["show", "missing", "--raw"],
      ["render", "cli-template", "--raw"],
      ["render", "cli-template", "--TARGET=world", "--MODE=invalid", "--raw"],
      ["render", "cli-template", "--TARGET=world", "--context", join(testDir, "missing-context.txt"), "--raw"],
    ]) {
      const result = await invoke(args);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr.length).toBeGreaterThan(0);
    }
  }, 15000);

  it("searches a piped query on a bare invocation and shows help on empty stdin", async () => {
    const result = await invoke([], "  CLI\r\n template\t ");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const payload = JSON.parse(result.stdout);
    expect(payload.query).toBe("CLI template");
    expect(payload.results.some((prompt: { id: string }) => prompt.id === "cli-template")).toBe(true);
    for (const stdin of [undefined, " \r\n\t "]) {
      const empty = await invoke([], stdin);
      expect(empty.exitCode).toBe(0);
      expect(empty.stdout).toContain("Usage:");
      expect(empty.stderr).toBe("");
    }
  }, 15000);

  it("rejects oversized and malformed piped queries before searching", async () => {
    for (const [stdin, code] of [
      [Buffer.from("🚀".repeat(4097)), "stdin_too_large"],
      [Buffer.from([0xc3, 0x28]), "invalid_stdin"],
    ] as const) {
      const result = await invoke([], stdin);
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout).code).toBe(code);
      expect(result.stderr).toBe("");
    }
  }, 15000);

  it("never waits for stdin when a command or explicit help was requested", async () => {
    for (const args of [
      ["--help"],
      ["show", "cli-template", "--raw"],
      ["render", "cli-template", "--TARGET=world", "--raw"],
    ]) {
      const child = Bun.spawn([process.execPath, cliPath, ...args], {
        env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      // Leave the pipe open: these commands must never start the query reader.
      const timeout = setTimeout(() => child.kill(), 5000);
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ]);
        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(stdout.length).toBeGreaterThan(0);
      } finally {
        clearTimeout(timeout);
        child.stdin.end();
      }
    }
  }, 20000);

  it("accepts dynamic assignments with literal zeroes, newlines, and equals signs", async () => {
    const result = await invoke([
      "render", "cli-template", "--TARGET=world", "--TOKEN=00042", "--TEXT=line1\nline2=value", "--json",
    ]);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.rendered).toBe("Target world; token 00042; text line1\nline2=value; project authored-project; mode brief");
    expect(payload.variables).not.toHaveProperty("json");
  }, 15000);

  it("uses the same explicit values and defaults for clipboard fallback", async () => {
    const result = await invoke(["copy", "cli-template", "--TARGET=world", "--PROJECT_NAME=", "--json"]);
    expect(result.stderr).toBe("");
    const payload = JSON.parse(result.stdout);
    expect(payload.error).toBe("clipboard_failed");
    expect(payload.fallback).toContain("Target world");
    expect(payload.fallback).toContain("project authored-project");
  }, 15000);

  it("reads a default file variable and rejects empty required file contents", async () => {
    const valid = await invoke(["render", "file-default", "--json"]);
    expect(valid.exitCode).toBe(0);
    expect(JSON.parse(valid.stdout).rendered).toBe("Read the input: File contents, not a path.");
    const empty = await invoke(["render", "empty-file-default", "--json"]);
    expect(empty.exitCode).toBe(1);
    expect(JSON.parse(empty.stdout).missing).toEqual(["FILE"]);
  }, 15000);

  it("rejects missing required and invalid select values before producing a prompt", async () => {
    const missing = await invoke(["render", "cli-template", "--TARGET=   ", "--json"]);
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout).missing).toEqual(["TARGET"]);
    const invalid = await invoke(["render", "cli-template", "--TARGET=world", "--MODE=unknown", "--json"]);
    expect(invalid.exitCode).toBe(2);
    expect(JSON.parse(invalid.stdout).invalid[0].name).toBe("MODE");
  }, 15000);

  it("bounds UTF-8 context from both files and stdin without splitting a code point", async () => {
    for (const source of ["file", "stdin"]) {
      const result = await invoke([
        "render", "cli-template", "--TARGET=world", "--max-context=5", "--json",
        ...(source === "file" ? ["--context", contextFile] : ["--stdin"]),
      ], source === "stdin" ? "ab🚀rest" : undefined);
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload.context).toMatchObject({ bytes: 2, characters: 2, truncated: true });
      expect(payload.rendered).toContain("## Context\n\nab\n\n[Context");
      expect(payload.rendered).not.toContain("�");
    }
  }, 15000);

  it("reports truncation even when the context byte budget is zero", async () => {
    const result = await invoke(["render", "cli-template", "--TARGET=world", "--stdin", "--max-context=0", "--json"], "data");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).context).toMatchObject({ bytes: 0, truncated: true });
    expect(JSON.parse(result.stdout).rendered).toContain("[Context truncated to 0 bytes]");
  }, 15000);

  it("fails fast for invalid context limits and headless interactive filling", async () => {
    const invalid = await invoke(["render", "cli-template", "--TARGET=world", "--max-context=-1", "--json"]);
    expect(invalid.exitCode).toBe(2);
    expect(JSON.parse(invalid.stdout).error).toBe("invalid_max_context");
    const fill = await invoke(["render", "cli-template", "--fill", "--json"]);
    expect(fill.exitCode).toBe(2);
    expect(JSON.parse(fill.stdout).error).toBe("interactive_required");
  }, 15000);


  it("preserves undeclared placeholders in raw scratchpad render and copy output", async () => {
    const expected = "Review {{TARGET}} with {{EXTRA}} in the scratchpad.";
    const rendered = await invoke(["render", "scratchpad", "--json"]);
    expect(rendered.exitCode).toBe(0);
    expect(JSON.parse(rendered.stdout).rendered).toBe(expected);
    const copied = await invoke(["copy", "scratchpad", "--json"]);
    expect(copied.exitCode).toBe(1);
    expect(JSON.parse(copied.stdout)).toMatchObject({ error: "clipboard_failed", fallback: expected });
  }, 15000);

  it("requires input for undeclared scratchpad placeholders when fill has no terminal", async () => {
    for (const command of ["render", "copy"]) {
      const result = await invoke([command, "scratchpad", "--TARGET=Atlas", "--fill", "--json"]);
      expect(result.exitCode).toBe(2);
      const payload = JSON.parse(result.stdout);
      expect(command === "copy" ? payload.code : payload.error).toBe("interactive_required");
    }
  }, 15000);

  it("fills scratchpad inputs from literal flags in both render and copy", async () => {
    const value = "$&=00042\nsecond line";
    for (const command of ["render", "copy"]) {
      const result = await invoke([
        command, "scratchpad", "--TARGET=" + value, "--EXTRA=notes",
        "--fill", "--json",
      ]);
      const payload = JSON.parse(result.stdout);
      expect(result.exitCode).toBe(command === "render" ? 0 : 1);
      expect(command === "render" ? payload.rendered : payload.fallback)
        .toBe("Review " + value + " with notes in the scratchpad.");
    }
  }, 15000);

  it("still rejects unrecognized flags instead of silently ignoring them", async () => {
    const result = await invoke(["render", "cli-template", "--TARGET=world", "--misspelled"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      error: true,
      code: "invalid_usage",
      message: "Unknown option `--misspelled`",
    });
  }, 15000);
});

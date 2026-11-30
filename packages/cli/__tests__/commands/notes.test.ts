/**
 * Tests for notes command — note management on prompts
 *
 * Tests authentication and argument errors without network access.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { notesCommand } from "../../src/commands/notes";

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;
let env: NodeJS.ProcessEnv;

const originalLog = console.log;
const originalError = console.error;
const originalExit = process.exit;

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;
  const directory = mkdtempSync(join(tmpdir(), "jfp-notes-arguments-"));
  env = {
    ...process.env,
    JFP_HOME: directory,
    XDG_CONFIG_HOME: join(directory, ".config"),
    JFP_TOKEN: undefined,
    JFP_PREMIUM_API_URL: "http://127.0.0.1:1/api",
  };

  console.log = (...args: unknown[]) => {
    output.push(args.join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.join(" "));
  };
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`process.exit(${code})`);
  }) as never;
});

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  process.exit = originalExit;
});

describe("notesCommand", () => {
  it("requires authentication without requiring a local prompt first (JSON)", async () => {
    await expect(notesCommand("unsynced-personal-prompt", { json: true }, env))
      .rejects.toThrow("process.exit(1)");
    expect(exitCode).toBe(1);
    const json = JSON.parse(output.join(""));
    expect(json.error).toBe(true);
    expect(json.code).toBe("not_authenticated");
  });

  it("explains how to authenticate for notes", async () => {
    await expect(notesCommand("unsynced-personal-prompt", {}, env))
      .rejects.toThrow("process.exit(1)");
    expect(exitCode).toBe(1);
    const allOutput = [...output, ...errors].join(" ");
    expect(allOutput).toContain("logged in");
  });

  it.each(["", "   "])("rejects empty --add content instead of listing notes: %j", async (add) => {
    await expect(notesCommand("idea-wizard", { json: true, add }, env))
      .rejects.toThrow("process.exit(1)");
    expect(exitCode).toBe(1);
    const json = JSON.parse(output.join(""));
    expect(json.code).toBe("empty_note");
  });

  it("rejects contradictory note mutations", async () => {
    await expect(notesCommand("idea-wizard", { json: true, add: "A note", delete: "note-id" }, env))
      .rejects.toThrow("process.exit(1)");
    expect(JSON.parse(output.join("")).code).toBe("invalid_options");
  });
});

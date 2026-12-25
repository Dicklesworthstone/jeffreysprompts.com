/**
 * Tests for completion command — shell completion script generation
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { join } from "node:path";
import { completionCommand } from "../../src/commands/completion";

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalWrite = process.stdout.write;
const originalError = console.error;
const originalExit = process.exit;

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;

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
    throw new Error(`process.exit(${code})`);
  }) as never;
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalWrite;
  console.error = originalError;
  process.exit = originalExit;
});

describe("completionCommand", () => {
  it("generates bash completion script", async () => {
    await completionCommand({ shell: "bash" });
    const script = output.join("\n");
    expect(script).toContain("_jfp_completions");
    expect(script).toContain("complete -F _jfp_completions jfp");
  });

  it("generates zsh completion script", async () => {
    await completionCommand({ shell: "zsh" });
    const script = output.join("\n");
    expect(script).toContain("#compdef jfp");
    expect(script).toContain("compdef _jfp jfp");
  });

  it("generates fish completion script", async () => {
    await completionCommand({ shell: "fish" });
    const script = output.join("\n");
    expect(script).toContain("complete -c jfp");
    expect(script).toContain("__fish_use_subcommand");
  });

  it("bash script includes all commands", async () => {
    await completionCommand({ shell: "bash" });
    const script = output.join("\n");
    expect(script).toContain("list");
    expect(script).toContain("search");
    expect(script).toContain("show");
    expect(script).toContain("export");
    expect(script).toContain("login");
    expect(script).toContain("interactive");
  });

  it("bash script includes option completions for --shell", async () => {
    await completionCommand({ shell: "bash" });
    const script = output.join("\n");
    expect(script).toContain("bash zsh fish");
  });

  it("zsh script includes option specs", async () => {
    await completionCommand({ shell: "zsh" });
    const script = output.join("\n");
    expect(script).toContain("--json");
    expect(script).toContain("--shell");
  });

  it("fish script includes command-specific options", async () => {
    await completionCommand({ shell: "fish" });
    const script = output.join("\n");
    expect(script).toContain("__fish_seen_subcommand_from");
  });

  it("normalizes shell name case-insensitively", async () => {
    await completionCommand({ shell: "BASH" });
    const script = output.join("\n");
    expect(script).toContain("_jfp_completions");
  });

  it("refuses a shell it doesn't know instead of printing the login shell's script", async () => {
    await expect(completionCommand({ shell: "powershell" })).rejects.toThrow("process.exit(1)");
    expect(exitCode).toBe(1);
    expect(errors.join(" ")).toContain("Unknown shell");
    expect(output).toEqual([]);
  });

  it.each([
    [["bash"], "complete -F _jfp_completions jfp"],
    [["fish"], "complete -c jfp"],
    [["--shell", "bash"], "complete -F _jfp_completions jfp"],
  ])("jfp completion %p prints that shell's script", (args, expected) => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../../../jfp.ts"), "completion", ...args], {
      env: { ...process.env, SHELL: "/bin/zsh", JFP_NO_UPDATE_CHECK: "1" },
    });
    expect(run.stdout.toString()).toContain(expected);
    expect(run.stdout.toString()).not.toContain("#compdef");
  });

  it("uses CAC context when provided", async () => {
    const mockOutput = "# CAC generated completion";
    await completionCommand({ shell: "bash" }, {
      generateCompletion: () => mockOutput,
    });
    expect(output.join("").trimEnd()).toBe(mockOutput);
  });
});

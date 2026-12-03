import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { suggestCommand } from "../../src/commands/suggest";
import { getConfigDir } from "../../src/lib/config";
import { prompts } from "@jeffreysprompts/core/prompts";
import { resetModelState } from "@jeffreysprompts/core/search";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalWrite = process.stdout.write;
const originalError = console.error;
const originalExit = process.exit;
const originalFetch = globalThis.fetch;
let originalEnv: NodeJS.ProcessEnv;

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
    throw new Error("process.exit");
  }) as never;
  originalEnv = { ...process.env };
  const directory = mkdtempSync(join(tmpdir(), "jfp-suggest-test-"));
  process.env.JFP_HOME = directory;
  process.env.XDG_CONFIG_HOME = join(directory, ".config");
  delete process.env.JFP_TOKEN;
  mkdirSync(getConfigDir(), { recursive: true });
  writeFileSync(join(getConfigDir(), "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeFileSync(join(getConfigDir(), "registry.json"), JSON.stringify({ prompts, version: "suggest-test" }));
  globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalWrite;
  console.error = originalError;
  process.exit = originalExit;
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
});

describe("suggestCommand", () => {
  it("outputs JSON suggestions for a task", async () => {
    await suggestCommand("improve documentation", { json: true, limit: 3 });
    const payload = JSON.parse(output.join(""));
    expect(payload.task).toBe("improve documentation");
    expect(payload.suggestions.length).toBeGreaterThan(0);
    expect(payload.suggestions.length).toBeLessThanOrEqual(3);
    expect(payload.suggestions[0]).toHaveProperty("id");
    expect(payload.suggestions[0]).toHaveProperty("matchedFields");
  });

  it("returns error payload and exits for empty task", async () => {
    await expect(suggestCommand("", { json: true })).rejects.toThrow();
    const payload = JSON.parse(output.join(""));
    expect(payload.error).toBe("empty_task");
    expect(exitCode).toBe(1);
  });

  describe("category and tag filters", () => {
    beforeEach(() => {
      const catalog = [
        ...Array.from({ length: 25 }, (_, index) => ({
          ...prompts[0], id: `quasar-decoy-${index}`, title: "Quasar",
          category: "ideation", tags: ["release"],
        })),
        { ...prompts[0], id: "release-guide", title: "Publishing guide", description: "Quasar release notes", category: "documentation", tags: ["release"] },
        { ...prompts[0], id: "quasar-handbook", title: "Quasar handbook", category: "documentation", tags: ["handbook"] },
        { ...prompts[0], id: "internal-guide", title: "Quasar", category: "documentation", tags: ["internal"] },
      ];
      writeFileSync(join(getConfigDir(), "registry.json"), JSON.stringify({ prompts: catalog, version: "filtered-suggestions" }));
    });

    it("applies combined filters before the suggestion limit", async () => {
      await suggestCommand("quasar", { json: true, category: "documentation", tag: "release", limit: 1 });
      const result = JSON.parse(output.join(""));
      expect(result.suggestions.map((suggestion: { id: string }) => suggestion.id)).toEqual(["release-guide"]);
      expect(result.total).toBe(1);
    });

    it("keeps semantic reranking within the filtered candidate set", async () => {
      // Exercise the real hash fallback without downloading an optional model.
      const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
      const originalWarn = console.warn;
      Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
      console.warn = () => {};
      resetModelState();
      try {
        await suggestCommand("quasar", { json: true, semantic: true, category: "documentation", tag: [" release, ", "handbook, release "], limit: 2 });
        const result = JSON.parse(output.join(""));
        expect(result.suggestions.map((suggestion: { id: string }) => suggestion.id).sort()).toEqual(["quasar-handbook", "release-guide"]);
        expect(result.suggestions.every((suggestion: { category: string }) => suggestion.category === "documentation")).toBe(true);
      } finally {
        resetModelState();
        console.warn = originalWarn;
        if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
        else Reflect.deleteProperty(globalThis, "window");
      }
    });

    it("keeps unknown and disjoint filters empty", async () => {
      for (const filters of [{ category: "unknown-category" }, { tag: "unknown-tag" }, { category: "ideation", tag: "handbook" }]) {
        output = [];
        await suggestCommand("quasar", { json: true, semantic: true, ...filters });
        expect(JSON.parse(output.join("")).suggestions).toEqual([]);
      }
    });
  });
});

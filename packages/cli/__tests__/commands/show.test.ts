import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { showCommand } from "../../src/commands/show";

const sharedJfpHome = process.env.JFP_HOME;

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalWrite = process.stdout.write;
const originalError = console.error;
const originalExit = process.exit;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  // Some tests serve an empty catalog. Kept in the shared home, it would hide
  // every prompt from the test files that run after this one.
  process.env.JFP_HOME = mkdtempSync(join(tmpdir(), "jfp-show-test-"));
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
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalWrite;
  console.error = originalError;
  process.exit = originalExit;
  globalThis.fetch = originalFetch;
  if (sharedJfpHome === undefined) delete process.env.JFP_HOME;
  else process.env.JFP_HOME = sharedJfpHome;
});

describe("showCommand", () => {
  it("outputs JSON for a valid prompt", async () => {
    await showCommand("idea-wizard", { json: true });
    const payload = JSON.parse(output.join(""));
    expect(payload.id).toBe("idea-wizard");
    expect(payload.title).toBe("The Idea Wizard");
  });

  it("outputs only prompt content when --raw is set, including through a pipe", async () => {
    await showCommand("idea-wizard", { json: true });
    const expected = JSON.parse(output.join("")).content;
    output = [];
    await showCommand("idea-wizard", { raw: true });
    expect(output.join("")).toBe(expected + "\n");
    expect(errors).toEqual([]);
  });

  it("honors an explicit --json override alongside --raw", async () => {
    await showCommand("idea-wizard", { raw: true, json: true });
    expect(JSON.parse(output.join("")).id).toBe("idea-wizard");
  });

  it("returns not_found JSON and exits for missing prompt", async () => {
    const originalToken = process.env.JFP_TOKEN;
    const originalJfpHome = process.env.JFP_HOME;
    const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    delete process.env.JFP_TOKEN;
    delete process.env.XDG_CONFIG_HOME;
    process.env.JFP_HOME = `/tmp/jfp-show-test-no-auth-${process.pid}-${Date.now()}`;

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

      if (url.includes("/cli/prompts/missing-prompt")) {
        throw new Error("showCommand should not query the premium API when unauthenticated");
      }

      return new Response("Not found", { status: 404 });
    };

    try {
      try {
        await showCommand("missing-prompt", { json: true });
      } catch (e) {
        if ((e as Error).message !== "process.exit") throw e;
      }
    } finally {
      if (originalToken === undefined) {
        delete process.env.JFP_TOKEN;
      } else {
        process.env.JFP_TOKEN = originalToken;
      }
      if (originalJfpHome === undefined) {
        delete process.env.JFP_HOME;
      } else {
        process.env.JFP_HOME = originalJfpHome;
      }
      if (originalXdgConfigHome === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
      }
    }
    
    expect(exitCode).toBe(1);
    const payload = JSON.parse(output.join(""));
    expect(payload.error).toBe("not_found");
  });

  it("falls back to the API for personal prompts outside the local registry", async () => {
    const originalToken = process.env.JFP_TOKEN;
    process.env.JFP_TOKEN = "env-token-xyz";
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

      if (url.includes("/cli/prompts/personal-only")) {
        return new Response(
          JSON.stringify({
            id: "personal-only",
            title: "Personal Prompt",
            description: "Only available from the premium API",
            content: "Personal prompt body",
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

    try {
      await showCommand("personal-only", { json: true });
    } finally {
      if (originalToken === undefined) {
        delete process.env.JFP_TOKEN;
      } else {
        process.env.JFP_TOKEN = originalToken;
      }
    }
    const payload = JSON.parse(output.join(""));

    expect(payload.id).toBe("personal-only");
    expect(payload.title).toBe("Personal Prompt");
    expect(payload.content).toBe("Personal prompt body");
    expect(payload.updatedAt).toBe("2026-02-02");
    expect(payload.difficulty).toBe("advanced");
    expect(payload.estimatedTokens).toBe(321);
    expect(payload.variables).toEqual([
      {
        name: "TARGET_NAME",
        label: "Target Name",
        type: "text",
        required: true,
      },
    ]);
  });
});

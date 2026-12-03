import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { searchCommand } from "../../src/commands/search";
import { getConfigDir } from "../../src/lib/config";
import { saveCredentials } from "../../src/lib/credentials";
import { prompts } from "@jeffreysprompts/core/prompts";
import { join } from "path";
import { tmpdir } from "os";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";

// Mock console.log to capture output
let output: string[] = [];
const originalLog = console.log;
const originalWrite = process.stdout.write;
const originalFetch = globalThis.fetch;
let originalEnv: NodeJS.ProcessEnv;
let testHome: string;

beforeEach(() => {
  output = [];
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

  // Isolate environment
  originalEnv = { ...process.env };
  testHome = join(tmpdir(), `jfp-search-test-${Date.now()}-${Math.random()}`);
  mkdirSync(testHome, { recursive: true });
  process.env.HOME = testHome;
  process.env.JFP_HOME = testHome;
  delete process.env.JFP_TOKEN;
  delete process.env.XDG_CONFIG_HOME;
  mkdirSync(getConfigDir(), { recursive: true });
  writeFileSync(join(getConfigDir(), "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeFileSync(join(getConfigDir(), "registry.json"), JSON.stringify({ prompts, version: "search-test" }));
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalWrite;
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
  try {
    rmSync(testHome, { recursive: true, force: true });
  } catch {}
});

describe("searchCommand", () => {
  describe("human-readable output", () => {
    it("should find matching prompts", async () => {
      await searchCommand("idea", {});
      const text = output.join("\n");
      expect(text).toContain("idea-wizard");
    });

    it("should show match scores", async () => {
      await searchCommand("documentation", {});
      const text = output.join("\n");
      expect(text.toLowerCase()).toContain("score");
    });

    it("should handle no results gracefully", async () => {
      await searchCommand("xyznonexistent123", {});
      const text = output.join("\n");
      // Should contain no prompts found or empty results
      const isEmpty = text.includes('"results": []') || text.toLowerCase().includes("no prompts found");
      expect(isEmpty).toBe(true);
    });
  });

  describe("JSON output", () => {
    it("should output valid JSON with results array", async () => {
      await searchCommand("idea", { json: true });
      const json = JSON.parse(output.join(""));
      expect(json).toHaveProperty("results");
      expect(Array.isArray(json.results)).toBe(true);
    });

    it("should include result fields", async () => {
      await searchCommand("wizard", { json: true });
      const json = JSON.parse(output.join(""));

      expect(json.results.length).toBeGreaterThan(0);
      const result = json.results[0];

      // Result schema (flat structure)
      expect(result).toHaveProperty("id");
      expect(result).toHaveProperty("title");
      expect(result).toHaveProperty("score");
      expect(result).toHaveProperty("source");
    });

    it("should include prompt details in results", async () => {
      await searchCommand("wizard", { json: true });
      const json = JSON.parse(output.join(""));
      const result = json.results[0];

      expect(result).toHaveProperty("id");
      expect(result).toHaveProperty("title");
      expect(result).toHaveProperty("description");
      expect(result).toHaveProperty("category");
    });

    it("should return empty results array for no matches", async () => {
      await searchCommand("xyznonexistent123", { json: true });
      const json = JSON.parse(output.join(""));
      expect(json.results).toEqual([]);
    });
  });

  describe("search quality", () => {
    it("should rank title matches highly", async () => {
      await searchCommand("wizard", { json: true });
      const json = JSON.parse(output.join(""));

      // idea-wizard should be first since "wizard" is in title
      expect(json.results[0].id).toBe("idea-wizard");
    });

    it("should find prompts by description keywords", async () => {
      await searchCommand("improvement", { json: true });
      const json = JSON.parse(output.join(""));

      expect(json.results.length).toBeGreaterThan(0);
      expect(json.results.some((r: { id: string }) => r.id === "idea-wizard")).toBe(true);
    });

    it("should find prompts by tag", async () => {
      await searchCommand("ultrathink", { json: true });
      const json = JSON.parse(output.join(""));

      expect(json.results.length).toBeGreaterThan(0);
      // All results should have ultrathink tag or related content
    });
  });

  describe("category and tag filters", () => {
    beforeEach(() => {
      const catalog = [
        ...Array.from({ length: 25 }, (_, index) => ({
          ...prompts[0], id: `quasar-decoy-${index}`, title: "Quasar",
          category: "ideation", tags: ["release"],
        })),
        { ...prompts[0], id: "release-guide", title: "Publishing guide", description: "Quasar release notes", category: "documentation", tags: ["release"] },
        { ...prompts[0], id: "internal-guide", title: "Quasar", category: "documentation", tags: ["internal"] },
      ];
      writeFileSync(join(getConfigDir(), "registry.json"), JSON.stringify({ prompts: catalog, version: "filtered-catalog" }));
      mkdirSync(join(getConfigDir(), "local"), { recursive: true });
      writeFileSync(join(getConfigDir(), "local", "local-guide.md"), [
        "---", "id: local-guide", "title: Quasar handbook", "category: documentation", "tags: [handbook]", "---", "Quasar team instructions.",
      ].join("\n"));
    });

    it("filters the current catalog before applying the ranked result limit", async () => {
      await searchCommand("quasar", { json: true, local: true, category: "documentation", tag: "release", limit: 1 });
      const json = JSON.parse(output.join(""));
      expect(json.results.map((result: { id: string }) => result.id)).toEqual(["release-guide"]);
      expect(json.results[0]).toMatchObject({ category: "documentation", tags: ["release"], source: "local" });
    });

    it("combines category with any trimmed comma-separated tag across cached and local prompts", async () => {
      await searchCommand("quasar", { json: true, local: true, category: "documentation", tag: " release, handbook, , release ", limit: 10 });
      const json = JSON.parse(output.join(""));
      expect(json.results.map((result: { id: string }) => result.id).sort()).toEqual(["local-guide", "release-guide"]);
    });

    it("returns no results for unknown filters rather than retrying without them", async () => {
      for (const filters of [{ category: "unknown-category" }, { tag: "unknown-tag" }, { category: "ideation", tag: "handbook" }]) {
        output = [];
        await searchCommand("quasar", { json: true, local: true, ...filters });
        expect(JSON.parse(output.join("")).results).toEqual([]);
      }
    });
  });

  describe("JSON schema stability (golden test)", () => {
    it("should maintain stable SearchResult schema for agents", async () => {
      await searchCommand("idea", { json: true });
      const json = JSON.parse(output.join(""));
      expect(json).toHaveProperty("results");
      expect(json).toHaveProperty("query");
      expect(json).toHaveProperty("authenticated");

      const result = json.results[0];

      // These fields MUST exist - breaking changes break agent integrations
      expect(result).toHaveProperty("id");
      expect(result).toHaveProperty("title");
      expect(result).toHaveProperty("score");
      expect(result).toHaveProperty("source");

      // score must be a number
      expect(typeof result.score).toBe("number");

      // source must indicate where result came from
      expect(["local", "mine", "saved", "collection"]).toContain(result.source);
    });
  });

  describe("authentication flags", () => {
    const originalExit = process.exit;

    afterEach(() => {
      process.exit = originalExit;
    });

    it("requires login for --mine", async () => {
      let exitCode: number | undefined;
      process.exit = ((code?: number) => {
        exitCode = code;
        throw new Error("EXIT_" + code);
      }) as never;

      try {
        await searchCommand("test", { json: true, mine: true });
      } catch {
        // Expected
      }

      const parsed = JSON.parse(output.join(""));
      expect(parsed.error).toBe(true);
      expect(parsed.code).toBe("not_authenticated");
      expect(exitCode).toBe(1);
    });

    it("requires login for --saved", async () => {
      let exitCode: number | undefined;
      process.exit = ((code?: number) => {
        exitCode = code;
        throw new Error("EXIT_" + code);
      }) as never;

      try {
        await searchCommand("test", { json: true, saved: true });
      } catch {
        // Expected
      }

      const parsed = JSON.parse(output.join(""));
      expect(parsed.error).toBe(true);
      expect(parsed.code).toBe("not_authenticated");
      expect(exitCode).toBe(1);
    });

    it("--local works without authentication", async () => {
      await searchCommand("idea", { json: true, local: true });
      const json = JSON.parse(output.join(""));
      expect(json.results.length).toBeGreaterThan(0);
      expect(json.authenticated).toBe(false);
    });

    it("--local searches bundled and user files without refreshing expired credentials", async () => {
      await saveCredentials({
        access_token: "expired-token",
        refresh_token: "refresh-token",
        expires_at: "2020-01-01T00:00:00.000Z",
        email: "offline@example.com",
        tier: "premium",
        user_id: "offline-user",
      });
      const configDir = getConfigDir();
      mkdirSync(join(configDir, "local"), { recursive: true });
      writeFileSync(join(configDir, "local", "scratchpad.md"), "A scratchpad release checklist.");
      mkdirSync(join(configDir, "library"), { recursive: true });
      writeFileSync(join(configDir, "library", "prompts.json"), JSON.stringify([{
        id: "synced-checklist",
        title: "Synced checklist",
        content: "A synced checklist for offline use.",
        saved_at: "2025-01-01T00:00:00.000Z",
      }]));
      const credentialsBefore = readFileSync(join(configDir, "credentials.json"), "utf8");
      const requests: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        requests.push(String(input));
        throw new Error("Unexpected network request");
      }) as typeof fetch;

      for (const [query, expectedId] of [
        ["wizard", "idea-wizard"],
        ["scratchpad", "scratchpad"],
        ["synced", "synced-checklist"],
      ]) {
        output = [];
        await searchCommand(query, { json: true, local: true });
        const result = JSON.parse(output.join(""));
        expect(result.results.some((prompt: { id: string }) => prompt.id === expectedId)).toBe(true);
        expect(result.authenticated).toBe(false);
      }

      expect(requests).toEqual([]);
      expect(readFileSync(join(configDir, "credentials.json"), "utf8")).toBe(credentialsBefore);
    });

    it("--local keeps a stale registry snapshot without background revalidation", async () => {
      const configDir = getConfigDir();
      mkdirSync(configDir, { recursive: true });
      const cachedPrompt = {
        ...prompts[0],
        id: "offline-snapshot",
        title: "Offline snapshot checklist",
        content: "Review this offline snapshot checklist.",
      };
      const cache = JSON.stringify({ prompts: [cachedPrompt], version: "offline-revision" });
      const meta = JSON.stringify({
        version: "offline-revision",
        fetchedAt: "2020-01-01T00:00:00.000Z",
        promptCount: 1,
        etag: "offline-revision",
      });
      writeFileSync(join(configDir, "registry.json"), cache);
      writeFileSync(join(configDir, "registry.meta.json"), meta);
      const requests: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        requests.push(String(input));
        return Response.json({ prompts: [prompts[1]], version: "replacement" });
      }) as typeof fetch;

      await searchCommand("snapshot", { json: true, local: true });

      const result = JSON.parse(output.join(""));
      expect(result.results.map((prompt: { id: string }) => prompt.id)).toEqual(["offline-snapshot"]);
      expect(requests).toEqual([]);
      expect(readFileSync(join(configDir, "registry.json"), "utf8")).toBe(cache);
      expect(readFileSync(join(configDir, "registry.meta.json"), "utf8")).toBe(meta);
    });

    it.each(["mine", "saved", "all"] as const)("rejects --local with --%s before network access", async (scope) => {
      process.exit = ((code?: number) => {
        throw new Error("EXIT_" + code);
      }) as never;
      const requests: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        requests.push(String(input));
        throw new Error("Unexpected network request");
      }) as typeof fetch;

      await expect(searchCommand("idea", { json: true, local: true, [scope]: true })).rejects.toThrow("EXIT_1");

      expect(JSON.parse(output.join(""))).toMatchObject({ error: true, code: "invalid_scope" });
      expect(requests).toEqual([]);
    });

    it("runs --local through the executable without contacting configured registry or auth servers", async () => {
      await saveCredentials({
        access_token: "expired-token",
        refresh_token: "refresh-token",
        expires_at: "2020-01-01T00:00:00.000Z",
        email: "offline@example.com",
        tier: "premium",
        user_id: "offline-user",
      });
      const requests: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          requests.push(new URL(request.url).pathname);
          return new Response("Unexpected network request", { status: 503 });
        },
      });

      try {
        const process = Bun.spawn([
          globalThis.process.execPath,
          "jfp.ts",
          "search",
          "wizard",
          "--local",
          "--json",
        ], {
          cwd: join(import.meta.dir, "../../../.."),
          env: {
            ...globalThis.process.env,
            JFP_REGISTRY_URL: new URL("api/prompts", server.url).href,
            JFP_PREMIUM_API_URL: new URL("api", server.url).href,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
          process.exited,
        ]);

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        const result = JSON.parse(stdout);
        expect(result.results.some((prompt: { id: string }) => prompt.id === "idea-wizard")).toBe(true);
        expect(requests).toEqual([]);
      } finally {
        server.stop(true);
      }
    });

    it("allows explicit personal search when authenticated via JFP_TOKEN", async () => {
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
              headers: {
                "Content-Type": "application/json",
              },
            }
          );
        }

        if (url.includes("/cli/prompts")) {
          return new Response(
            JSON.stringify({
              prompts: [
                {
                  id: "personal-only",
                  title: "Personal Prompt",
                  content: "Personal prompt instructions",
                  saved_at: "2026-01-11T01:00:00Z",
                  sources: ["mine"],
                  description: "Saved in premium library",
                  category: "workflow",
                  tags: ["premium"],
                  source: "mine",
                  score: 9.5,
                },
              ],
              pagination: { page: 1, limit: 100, total: 1, hasMore: false },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
              },
            }
          );
        }

        return new Response("Not found", { status: 404 });
      };

      await searchCommand("personal", { json: true, mine: true });
      const json = JSON.parse(output.join(""));

      expect(json.authenticated).toBe(true);
      expect(json.results).toHaveLength(1);
      expect(json.results[0].id).toBe("personal-only");
      expect(json.results[0].source).toBe("mine");
    });

    it("fails cleanly when explicit personal search is denied with 403", async () => {
      process.env.JFP_TOKEN = "env-token-xyz";
      let exitCode: number | undefined;
      process.exit = ((code?: number) => {
        exitCode = code;
        throw new Error("EXIT_" + code);
      }) as never;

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
              headers: {
                "Content-Type": "application/json",
              },
            }
          );
        }

        if (url.includes("/cli/prompts")) {
          return new Response(JSON.stringify({ error: "Forbidden" }), {
            status: 403,
            headers: {
              "Content-Type": "application/json",
            },
          });
        }

        return new Response("Not found", { status: 404 });
      };

      try {
        await searchCommand("personal", { json: true, mine: true });
      } catch {
        // Expected
      }

      const parsed = JSON.parse(output.join(""));
      expect(parsed.error).toBe(true);
      expect(parsed.code).toBe("premium_required");
      expect(exitCode).toBe(1);
    });
  });

  describe("limit option", () => {
    const originalExit = process.exit;

    afterEach(() => {
      process.exit = originalExit;
    });

    it("should respect --limit option", async () => {
      await searchCommand("prompt", { json: true, limit: "3" });
      const json = JSON.parse(output.join(""));
      expect(json.results.length).toBeLessThanOrEqual(3);
    });

    it("should reject invalid limit values", async () => {
      let exitCode: number | undefined;
      process.exit = ((code?: number) => {
        exitCode = code;
        throw new Error("EXIT_" + code);
      }) as never;

      try {
        await searchCommand("prompt", { json: true, limit: "-5" });
      } catch {
        // Expected
      }

      const parsed = JSON.parse(output.join(""));
      expect(parsed.error).toBe(true);
      expect(parsed.code).toBe("invalid_limit");
      expect(exitCode).toBe(1);
    });

    it("should accept numeric limit", async () => {
      await searchCommand("idea", { json: true, limit: 2 });
      const json = JSON.parse(output.join(""));
      expect(json.results.length).toBeLessThanOrEqual(2);
    });
  });
});

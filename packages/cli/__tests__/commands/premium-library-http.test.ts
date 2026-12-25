import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { getPrompt } from "@jeffreysprompts/core/prompts";

const date = "2026-01-11T01:00:00.000Z";
type Source = "mine" | "saved" | "pack";
const accountPrompt = (id: string, sources: Source[]) => ({
  id, title: `Nebula ${id}`, description: "Nebula account prompt", content: "Nebula project {{PROJECT}}.",
  category: "workflow", tags: ["nebula"], createdAt: date, updatedAt: date, saved_at: date,
  source: sources[0], sources,
  metadata: { variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }] },
});
const savedDetail = (id: string) => {
  const prompt = accountPrompt(id, ["saved"]);
  return {
    id, title: prompt.title, content: prompt.content, description: prompt.description,
    visibility: "premium", category: prompt.category, tags: prompt.tags, version: 1,
    createdAt: prompt.createdAt, updatedAt: prompt.updatedAt, metadata: prompt.metadata, author: null,
  };
};
const bookmark = (promptId: string, prompt: unknown) => ({
  id: `bookmark-${promptId}`, promptId, prompt, tags: [] as string[], personalRating: null as number | null, savedAt: date,
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "jfp-library-http-"));
  const config = join(directory, ".config", "jfp");
  mkdirSync(config, { recursive: true });
  const publicPrompts = ["public-saved", "public-unsaved"].map((id) => ({
    ...getPrompt("idea-wizard")!, id, title: `Nebula ${id}`,
    description: "Nebula public catalog prompt", content: "Nebula public instructions.", tags: ["nebula"],
  }));
  writeFileSync(join(config, "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeFileSync(join(config, "registry.json"), JSON.stringify({
    prompts: publicPrompts, version: "scope-fixture", bundles: [], workflows: [],
  }));
  const state = {
    prompts: [
      accountPrompt("mine-only", ["mine"]),
      accountPrompt("mine-saved", ["mine", "saved"]),
      accountPrompt("saved-private", ["saved"]),
      accountPrompt("pack-only", ["pack"]),
    ],
    saved: [
      bookmark("mine-saved", savedDetail("mine-saved")),
      bookmark("public-saved", null),
      bookmark("saved-private", savedDetail("saved-private")),
    ],
    expectedToken: "integration-token",
    detail: undefined as Record<string, unknown> | undefined,
    requests: [] as { path: string; method: string; page: number; body?: unknown }[],
    savedPage: undefined as undefined | ((page: number) => Response),
    saveStatus: 201,
    saveResponse: undefined as undefined | Record<string, unknown>,
    deleteResponse: undefined as undefined | (() => Response),
    pendingSave: undefined as undefined | Promise<Response>,
    onSave: undefined as undefined | (() => void),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const page = Number(url.searchParams.get("page") ?? "1");
      const entry = { path: url.pathname, method: request.method, page, body: undefined as unknown };
      state.requests.push(entry);
      if (request.headers.get("authorization") !== `Bearer ${state.expectedToken}`) {
        return Response.json({ error: "Missing token" }, { status: 401 });
      }
      if (state.detail && url.pathname === "/api/cli/prompts/live-template" && request.method === "GET") {
        return Response.json({ ok: true, data: { prompt: state.detail } });
      }
      if (url.pathname === "/api/cli/saved" && request.method === "POST") {
        entry.body = await request.json();
        state.onSave?.();
        if (state.pendingSave) return state.pendingSave;
        const { promptId } = entry.body as { promptId: string };
        return Response.json({ ok: true, data: state.saveResponse ?? {
          id: `bookmark-${promptId}`, promptId, savedAt: date, tags: [],
        } }, { status: state.saveStatus });
      }
      if (url.pathname === "/api/cli/saved" && request.method === "DELETE") {
        const body = await request.json() as { promptId: string };
        entry.body = body;
        if (state.deleteResponse) return state.deleteResponse();
        const i = state.saved.findIndex(row => row.promptId === body.promptId);
        if (i === -1) return Response.json({ ok: false, error: {
          code: "NOT_FOUND", message: "Saved prompt not found",
        } }, { status: 404 });
        state.saved.splice(i, 1);
        return Response.json({ ok: true, data: { deleted: true, promptId: body.promptId } });
      }
      const key = url.pathname === "/api/cli/prompts" ? "prompts"
        : url.pathname === "/api/cli/saved" ? "saved" : null;
      if (!key || request.method !== "GET") return Response.json({ error: "Unexpected endpoint" }, { status: 404 });
      if (key === "saved" && state.savedPage) return state.savedPage(page);
      const rows = state[key];
      const limit = 2;
      return Response.json({ ok: true, data: {
        [key]: rows.slice((page - 1) * limit, page * limit),
        pagination: { page, limit, total: rows.length, hasMore: page * limit < rows.length },
      } });
    },
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env, JFP_HOME: directory, XDG_CONFIG_HOME: join(directory, ".config"),
    JFP_TOKEN: "integration-token", JFP_PREMIUM_API_URL: new URL("api", server.url).href,
    JFP_REGISTRY_URL: new URL("unexpected-registry", server.url).href,
  };
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, "jfp.ts", ...args, "--json"], {
      cwd: join(import.meta.dir, "../../../.."), env, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(stderr).toBe("");
    return { exit, payload: JSON.parse(stdout) };
  };
  return {
    state, run, server, env, config,
    library: join(config, "library", "prompts.json"),
    meta: join(config, "library", "sync.meta.json"),
    lock: join(config, "library", ".sync.lock"),
  };
}
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

describe("premium library commands through the executable and canonical HTTP API", () => {
  it("reads complete account scopes with expired credentials without any network requests", async () => {
    const test = fixture();
    try {
      delete test.env.JFP_TOKEN;
      const credentials = {
        access_token: test.state.expectedToken, refresh_token: "refresh", email: "offline@example.com",
        user_id: "offline-user", tier: "premium", expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      };
      const credentialsPath = join(test.config, "credentials.json");
      writeFileSync(credentialsPath, JSON.stringify(credentials));
      expect((await test.run("sync")).exit).toBe(0);
      writeFileSync(credentialsPath, JSON.stringify({ ...credentials, expires_at: date }));
      writeFileSync(join(test.config, "config.json"), JSON.stringify({ registry: { autoRefresh: true, cacheTtl: 0 } }));
      test.state.requests.length = 0;

      const saved = await test.run("list", "--offline", "--saved");
      expect(saved.exit).toBe(0);
      expect(saved.payload.offline).toBe(true);
      expect(ids(saved.payload.prompts)).toEqual(["mine-saved", "public-saved", "saved-private"]);
      const mine = await test.run("search", "nebula", "--mine", "--offline");
      expect(mine.exit).toBe(0);
      expect(mine.payload.offline).toBe(true);
      expect(ids(mine.payload.results)).toEqual(["mine-only", "mine-saved"]);
      const all = await test.run("search", "nebula", "--offline", "--all", "--limit", "20");
      expect(all.exit).toBe(0);
      expect(ids(all.payload.results)).toEqual(["mine-only", "mine-saved", "pack-only", "public-saved", "public-unsaved", "saved-private"]);

      // Same device, different identity: private records cannot enter results.
      test.env.JFP_TOKEN = "other-account";
      for (const args of [["list", "--saved"], ["search", "nebula", "--all"]]) {
        const other = await test.run(...args, "--offline");
        expect(other.exit).not.toBe(0);
        expect(other.payload.code).toBe("offline_scope_unavailable");
      }
      const catalog = await test.run("list", "--offline");
      expect(ids(catalog.payload.prompts)).toEqual(["public-saved", "public-unsaved"]);
      const publicSearch = await test.run("search", "nebula", "--offline");
      expect(ids(publicSearch.payload.results)).toEqual(["public-saved", "public-unsaved"]);
      expect(test.state.requests).toEqual([]);
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it("says why account prompts are missing when the stored sign-in no longer works", async () => {
    const test = fixture();
    try {
      delete test.env.JFP_TOKEN;
      expect((await test.run("list")).payload.warning).toBeUndefined();

      writeFileSync(join(test.config, "credentials.json"), JSON.stringify({
        access_token: "old", refresh_token: "refused", email: "lapsed@example.com",
        user_id: "lapsed-user", tier: "premium", expires_at: date,
      }));
      for (const args of [["list"], ["search", "nebula"], ["search", "matches-nothing"]]) {
        const { exit, payload } = await test.run(...args);
        expect(exit).toBe(0);
        expect(payload.warning).toContain("Your sign-in has expired. Run 'jfp login'");
      }
      for (const args of [["list", "--mine"], ["search", "nebula", "--saved"]]) {
        const { exit, payload } = await test.run(...args);
        expect(exit).not.toBe(0);
        expect(payload).toMatchObject({ code: "not_authenticated", message: expect.stringContaining("has expired") });
      }
      const local = await test.run("search", "nebula", "--local");
      expect(local.payload.warning).toBeUndefined();

      // An outage is not an expired sign-in: signing in again would not help.
      test.server.stop(true);
      for (const args of [["list"], ["search", "nebula"]]) {
        const { payload } = await test.run(...args);
        expect(payload.warning).toContain("the server did not answer");
        expect(payload.warning).not.toContain("jfp login");
      }
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it("preserves category and tag filters across current-account scopes and offline fallback", async () => {
    const test = fixture();
    try {
      test.state.prompts = test.state.prompts.map((prompt) => ({
        ...prompt,
        category: prompt.id === "mine-only" ? "ideation" : "documentation",
        tags: prompt.id === "saved-private" ? ["handbook"] : ["release"],
      }));
      test.state.saved = test.state.saved.map((saved) => {
        const prompt = test.state.prompts.find((entry) => entry.id === saved.promptId);
        return prompt ? { ...saved, prompt: { ...savedDetail(prompt.id), category: prompt.category, tags: prompt.tags } } : saved;
      });
      expect((await test.run("sync")).exit).toBe(0);

      for (const offline of [false, true]) {
        if (offline) test.server.stop(true);
        for (const [scope, expected] of [
          ["mine", ["mine-saved"]],
          ["saved", ["mine-saved", "saved-private"]],
          ["all", ["mine-saved", "pack-only", "saved-private"]],
        ] as const) {
          const result = await test.run("search", "nebula", `--${scope}`, "--category", "documentation", "--tag", " release, ", "--tag", "handbook", "--limit", "20");
          expect(result.exit).toBe(0);
          expect(ids(result.payload.results)).toEqual([...expected].sort());
          expect(result.payload.results.every((prompt: { category: string }) => prompt.category === "documentation")).toBe(true);
          if (offline) expect(result.payload.offline).toBe(true);
        }
        const publicOnly = await test.run("search", "nebula", "--all", "--category", "ideation", "--tag", "nebula", "--limit", "20");
        expect(ids(publicOnly.payload.results)).toEqual(["public-saved", "public-unsaved"]);
      }

      const local = await test.run("search", "nebula", "--local", "--category", "documentation", "--tag", "release", "--limit", "20");
      expect(local.exit).toBe(0);
      expect(ids(local.payload.results)).toEqual(["mine-saved", "pack-only"]);
      const unknown = await test.run("search", "nebula", "--saved", "--category", "documentation", "--tag", "unknown-tag");
      expect(unknown.payload.results).toEqual([]);
      expect(unknown.payload.offline).toBe(true);
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it("renders and bookmarks an online-only private template before the first sync", async () => {
    const test = fixture();
    try {
      const metadata = {
        variables: [{ name: "MODE", label: "Mode", type: "select", required: true, options: ["deep", "quick"] }],
        tips: ["Check the result."], difficulty: "advanced",
      };
      const detail = { ...savedDetail("live-template"), content: "Review mode {{MODE}}", metadata, version: 3 };
      test.state.detail = detail;
      const shown = await test.run("show", "live-template");
      expect(shown.payload).toMatchObject({ ...metadata, created: "2026-01-11", version: "3" });
      const missing = await test.run("render", "live-template");
      expect(missing.payload).toMatchObject({ error: "missing_variables", missing: ["MODE"] });
      const invalid = await test.run("render", "live-template", "--MODE=other");
      expect(invalid.payload.error).toBe("invalid_variables");
      expect((await test.run("render", "live-template", "--MODE=deep")).payload.rendered).toBe("Review mode deep");

      test.state.detail = { ...detail, metadata: { variables: [{ name: "MODE", type: "select", options: 1 }] } };
      expect((await test.run("render", "live-template")).payload.error).toBe("invalid_response");
      expect((await test.run("save", "live-template")).payload.code).toBe("invalid_response");
      test.state.detail = { ...detail, id: "another-template" };
      expect((await test.run("show", "live-template")).payload.code).toBe("invalid_response");
      expect(test.state.requests.some((r) => r.method === "POST")).toBe(false);

      test.state.detail = detail;
      expect((await test.run("save", "live-template")).payload).toMatchObject({
        saved: true, prompt_id: "live-template", offline_cached: true,
      });
      expect(test.state.requests.filter((r) => r.method === "POST").map((r) => r.body)).toEqual([{ promptId: "live-template" }]);
      expect(test.state.requests.every((r) => r.path === "/api/cli/prompts/live-template" || r.path === "/api/cli/saved")).toBe(true);
      test.server.stop(true);
      expect((await test.run("render", "live-template", "--MODE=quick")).payload.rendered).toBe("Review mode quick");
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it("hydrates all pages and public bookmarks, then keeps mine, saved and pack scopes distinct online and offline", async () => {
    const test = fixture();
    try {
      const synced = await test.run("sync");
      expect(synced.exit).toBe(0);
      expect(synced.payload).toMatchObject({ synced: true, totalPrompts: 5, minePrompts: 2, savedPrompts: 3 });
      const snapshot = JSON.parse(readFileSync(test.library, "utf8"));
      expect(snapshot.schemaVersion).toBe(2);
      expect(snapshot.completeScopes).toEqual(["mine", "saved", "pack"]);
      expect(snapshot.prompts.find((prompt: { id: string }) => prompt.id === "mine-only").variables)
        .toEqual([{ name: "PROJECT", label: "Project", type: "text", required: true }]);
      expect(test.state.requests.filter((request) => request.path === "/api/cli/prompts").map((request) => request.page)).toEqual([1, 2]);
      expect(test.state.requests.filter((request) => request.path === "/api/cli/saved").map((request) => request.page)).toEqual([1, 2]);

      for (const [scope, expected] of [
        ["mine", ["mine-only", "mine-saved"]],
        ["saved", ["mine-saved", "public-saved", "saved-private"]],
      ] as const) {
        const listed = await test.run("list", `--${scope}`);
        expect(listed.exit).toBe(0);
        expect(ids(listed.payload.prompts)).toEqual([...expected].sort());
        const searched = await test.run("search", "nebula", `--${scope}`, "--limit", "20");
        expect(searched.exit).toBe(0);
        expect(ids(searched.payload.results)).toEqual([...expected].sort());
        expect(searched.payload.results.every((result: { source: string }) => result.source === scope)).toBe(true);
      }
      const all = await test.run("search", "nebula", "--all", "--limit", "20");
      expect(ids(all.payload.results)).toEqual(["mine-only", "mine-saved", "pack-only", "public-saved", "public-unsaved", "saved-private"]);
      expect(all.payload.results.find((row: { id: string }) => row.id === "pack-only").source).toBe("pack");
      expect(test.state.requests.every((request) => ["/api/cli/prompts", "/api/cli/saved"].includes(request.path))).toBe(true);

      test.server.stop(true);
      for (const [scope, expected] of [
        ["mine", ["mine-only", "mine-saved"]],
        ["saved", ["mine-saved", "public-saved", "saved-private"]],
      ] as const) {
        const listed = await test.run("list", `--${scope}`);
        expect(listed.exit).toBe(0);
        expect(listed.payload.offline).toBe(true);
        expect(ids(listed.payload.prompts)).toEqual([...expected].sort());
        const searched = await test.run("search", "nebula", `--${scope}`, "--limit", "20");
        expect(searched.exit).toBe(0);
        expect(searched.payload.offline).toBe(true);
        expect(ids(searched.payload.results)).toEqual([...expected].sort());
      }

      writeFileSync(test.library, JSON.stringify(snapshot.prompts.map(({ sources, ...prompt }: Record<string, unknown>) => prompt)));
      for (const args of [["list", "--mine"], ["search", "nebula", "--saved"]]) {
        const legacy = await test.run(...args);
        expect(legacy.exit).toBe(1);
        expect(legacy.payload.code).toBe("offline_scope_unavailable");
        expect(legacy.payload.message).toContain("jfp sync");
      }
      const local = await test.run("search", "nebula", "--local", "--limit", "20");
      expect(local.exit).toBe(0);
      expect(ids(local.payload.results)).toContain("mine-only");
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it.each(["network", "pagination", "unknown-public"] as const)("keeps the complete snapshot and metadata when a saved-library page fails: %s", async (failure) => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      const before = readFileSync(test.library, "utf8");
      const metaBefore = readFileSync(test.meta, "utf8");
      if (failure === "unknown-public") {
        test.state.saved = [bookmark("not-in-registry", null)];
      } else {
        test.state.savedPage = (page) => {
          if (page === 2 && failure === "network") return Response.json({ error: "Unavailable" }, { status: 503 });
          return Response.json({ ok: true, data: {
            saved: page === 1 ? test.state.saved.slice(0, 2) : test.state.saved.slice(2),
            pagination: { page, limit: 2, total: page === 2 ? 4 : 3, hasMore: page === 1 },
          } });
        };
      }
      const failed = await test.run("sync", "--force");
      expect(failed.exit).toBe(1);
      expect(failed.payload.code).toBe(failure === "network" ? "sync_failed" : "invalid_sync_payload");
      expect(readFileSync(test.library, "utf8")).toBe(before);
      expect(readFileSync(test.meta, "utf8")).toBe(metaBefore);
      expect(existsSync(test.lock)).toBe(false);
    } finally {
      test.server.stop(true);
    }
  }, 15000);

  it("accepts sparse saved pages after inaccessible bookmarks have been filtered by the server", async () => {
    const test = fixture();
    try {
      test.state.prompts = [];
      test.state.savedPage = (page) => Response.json({ ok: true, data: {
        saved: page === 1 ? [] : [bookmark("public-saved", null)],
        pagination: { page, limit: 2, total: 3, hasMore: page === 1 },
      } });
      const result = await test.run("sync");
      expect(result.exit).toBe(0);
      expect(result.payload.totalPrompts).toBe(1);
      expect(ids(JSON.parse(readFileSync(test.library, "utf8")).prompts)).toEqual(["public-saved"]);
      expect(test.state.requests.filter((request) => request.path === "/api/cli/saved").map((request) => request.page)).toEqual([1, 2]);
    } finally {
      test.server.stop(true);
    }
  });

  it("uses the canonical save contract and adds saved membership without losing ownership or claiming an incomplete cache is complete", async () => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      const before = JSON.parse(readFileSync(test.library, "utf8"));
      const saved = await test.run("save", "mine-only");
      expect(saved.exit).toBe(0);
      expect(saved.payload).toMatchObject({ saved: true, prompt_id: "mine-only", offline_cached: true });
      const after = JSON.parse(readFileSync(test.library, "utf8"));
      expect(after.lastSync).toBe(before.lastSync);
      expect(after.completeScopes).toEqual(before.completeScopes);
      expect(after.prompts.find((prompt: { id: string }) => prompt.id === "mine-only").sources).toEqual(["mine", "saved"]);
      expect(test.state.requests.at(-1)).toMatchObject({ path: "/api/cli/saved", method: "POST", body: { promptId: "mine-only" } });
      test.state.saveStatus = 200;
      expect((await test.run("save", "mine-only")).payload.already_saved).toBe(true);

      writeFileSync(test.library, JSON.stringify(before.prompts.map(({ sources, ...prompt }: Record<string, unknown>) => prompt)));
      expect((await test.run("save", "public-unsaved")).exit).toBe(0);
      const partial = JSON.parse(readFileSync(test.library, "utf8"));
      expect(partial.completeScopes).toEqual([]);
      test.server.stop(true);
      expect((await test.run("list", "--saved")).payload.code).toBe("offline_scope_unavailable");
    } finally {
      test.server.stop(true);
    }
  }, 15000);

  it("removes private and public bookmarks by ID, keeps owned prompts, and safely repeats the removal", async () => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      test.state.requests.length = 0;
      for (const id of ["mine-saved", "saved-private", "public-saved"]) {
        expect((await test.run("unsave", id)).payload).toMatchObject({
          saved: false, prompt_id: id, already_absent: false, offline_reconciled: true,
        });
      }
      expect((await test.run("unsave", "saved-private")).payload).toMatchObject({ saved: false, already_absent: true });
      expect(test.state.requests.map(r => [r.method, r.path])).toEqual(Array(4).fill(["DELETE", "/api/cli/saved"]));
      expect(test.state.requests[0].body).toEqual({ promptId: "mine-saved" });
      const cached = JSON.parse(readFileSync(test.library, "utf8"));
      expect(ids(cached.prompts)).toEqual(["mine-only", "mine-saved", "pack-only"]);
      expect(cached.prompts.find((p: { id: string }) => p.id === "mine-saved").sources).toEqual(["mine"]);
      expect((await test.run("list", "--saved", "--offline")).payload.prompts).toEqual([]);
      expect(ids((await test.run("list", "--mine", "--offline")).payload.prompts)).toEqual(["mine-only", "mine-saved"]);
    } finally { test.server.stop(true); }
  }, 60000);

  it("validates bookmark receipts before editing the offline cache", async () => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      const previous = readFileSync(test.library, "utf8");
      for (const response of [
        () => Response.json({ ok: true, data: { deleted: true, promptId: "another-id" } }),
        () => Response.json({ ok: false, error: { code: "NOT_FOUND", message: "Unknown route" } }, { status: 404 }),
        () => Response.json({ error: "Unavailable" }, { status: 503 }),
      ]) {
        test.state.deleteResponse = response;
        expect((await test.run("unsave", "mine-saved")).exit).toBe(1);
        expect(readFileSync(test.library, "utf8")).toBe(previous);
      }
      test.state.saveResponse = { id: "bm", promptId: "mine-saved", savedAt: date, tags: [], personalRating: null };
      expect((await test.run("save", "mine-saved", "--labels", "work", "--rating", "4.5")).exit).toBe(1);
      expect(readFileSync(test.library, "utf8")).toBe(previous);
    } finally { test.server.stop(true); }
  }, 60000);

  it("syncs mixed-case cloud UUIDs once and edits personal labels and half-star ratings independently of prompt tags", async () => {
    const test = fixture();
    const id = "aabbccdd-0000-1111-2222-334455667788";
    try {
      test.state.prompts = [accountPrompt(id, ["mine", "saved"])];
      test.state.saved = [{ ...bookmark(id.toUpperCase(), savedDetail(id)), tags: ["work"], personalRating: 0 }];
      expect((await test.run("sync")).payload.totalPrompts).toBe(1);
      const listed = (await test.run("list", "--saved", "--offline")).payload.prompts;
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id, tags: ["nebula"], bookmark: { tags: ["work"], personalRating: 0 } });
      const expected = { tags: ["daily", "private"], personalRating: 4.5 };
      test.state.saveResponse = { id: "bm", promptId: id.toUpperCase(), savedAt: date, ...expected };
      const updated = await test.run("save", id.toUpperCase(), "--labels", "daily,private", "--rating", "4.5");
      expect(updated.payload).toMatchObject({ saved: true, prompt_id: id, bookmark: expected });
      expect(test.state.requests.at(-1)?.body).toEqual({ promptId: id, ...expected });
      expect((await test.run("list", "--saved", "--offline")).payload.prompts[0]).toMatchObject({
        tags: ["nebula"], sources: ["mine", "saved"], bookmark: expected,
      });
      const cleared = { tags: [], personalRating: null };
      test.state.saveResponse = { ...test.state.saveResponse, ...cleared };
      expect((await test.run("save", id, "--clear-labels", "--rating", "none")).payload.bookmark).toEqual(cleared);
      expect(test.state.requests.at(-1)?.body).toEqual({ promptId: id, ...cleared });
      const count = test.state.requests.length;
      expect((await test.run("save", id, "--rating", "3.25")).payload.code).toBe("invalid_bookmark");
      expect(test.state.requests.length).toBe(count);

      // A first save may leave one known account record without certifying the
      // complete library. Editing its bookmark still needs only the save API.
      const partial = JSON.parse(readFileSync(test.library, "utf8"));
      writeFileSync(test.library, JSON.stringify({ ...partial, completeScopes: [], lastSync: null }));
      mkdirSync(join(test.config, "local"), { recursive: true });
      writeFileSync(join(test.config, "local", "shadow.json"), JSON.stringify({
        ...getPrompt("idea-wizard")!, id, content: "A scratchpad must not replace the account document.",
      }));
      test.state.saveResponse = { ...test.state.saveResponse, tags: ["first-save"] };
      const changed = await test.run("save", id, "--labels", "first-save");
      expect(changed.payload).toMatchObject({ saved: true, prompt_id: id, bookmark: { tags: ["first-save"] } });
      expect(test.state.requests.slice(count).map(request => [request.method, request.path])).toEqual([["POST", "/api/cli/saved"]]);
      const reconciled = JSON.parse(readFileSync(test.library, "utf8"));
      expect(reconciled.completeScopes).toEqual([]);
      expect(reconciled.prompts[0].content).toBe(partial.prompts[0].content);
    } finally { test.server.stop(true); }
  }, 60000);

  it("holds one lock across a paused remote save and atomic membership publication", async () => {
    const test = fixture();
    let finishSave: ((response: Response) => void) | undefined;
    try {
      expect((await test.run("sync")).exit).toBe(0);
      const before = readFileSync(test.library, "utf8");
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
      test.state.onSave = notifyStarted;
      test.state.pendingSave = new Promise<Response>((resolve) => { finishSave = resolve; });
      const saving = test.run("save", "public-unsaved");
      await started;
      expect(existsSync(test.lock)).toBe(true);
      const beforeSyncRequests = test.state.requests.length;
      const syncing = await test.run("sync", "--force");
      expect(syncing.exit).toBe(1);
      expect(syncing.payload.code).toBe("sync_in_progress");
      expect(test.state.requests.length).toBe(beforeSyncRequests);
      expect(readFileSync(test.library, "utf8")).toBe(before);
      finishSave(Response.json({ ok: true, data: { id: "bookmark-public-unsaved", promptId: "public-unsaved", savedAt: date } }, { status: 201 }));
      expect((await saving).exit).toBe(0);
      expect(existsSync(test.lock)).toBe(false);
      const snapshot = JSON.parse(readFileSync(test.library, "utf8"));
      expect(snapshot.prompts.find((prompt: { id: string }) => prompt.id === "public-unsaved").sources).toEqual(["saved"]);
      expect(snapshot.prompts.find((prompt: { id: string }) => prompt.id === "mine-only").sources).toEqual(["mine"]);
    } finally {
      finishSave?.(Response.json({ error: "Test ending" }, { status: 503 }));
      test.server.stop(true);
    }
  }, 15000);
  it("requires resync when the environment token changes and never promotes another account's snapshot on save", async () => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      const original = JSON.parse(readFileSync(test.library, "utf8"));
      expect(original.account).toMatch(/^[a-f0-9]{64}$/);
      expect(original.account).not.toContain("integration-token");
      const packsDir = join(test.config, "library", "packs");
      mkdirSync(packsDir, { recursive: true });
      const cachedPack = JSON.stringify({
        id: "previous-pack", version: "1.0.0", prompts: [{
          ...getPrompt("idea-wizard")!, id: "foreign-pack-only", title: "Nebula old pack", content: "Nebula previous account pack.",
        }],
      });
      writeFileSync(join(packsDir, "previous-pack.json"), cachedPack);
      writeFileSync(join(packsDir, "manifest.json"), JSON.stringify({
        schemaVersion: 1, generatedAt: date, entries: [{
          id: "previous-pack", title: "Previous pack", version: "1.0.0", promptCount: 1,
          installed: true, cachedAt: date, hash: createHash("sha256").update(cachedPack).digest("hex"),
        }],
      }));
      mkdirSync(join(test.config, "local"), { recursive: true });
      writeFileSync(join(test.config, "local", "local-note.md"), "Nebula locally authored note.");
      test.env.JFP_TOKEN = "different-token";
      test.state.expectedToken = "different-token";
      test.state.prompts = [];
      test.state.saved = [];
      const current = await test.run("search", "nebula", "--all", "--limit", "20");
      expect(current.exit).toBe(0);
      expect(ids(current.payload.results)).toEqual(["local-note", "public-saved", "public-unsaved"]);
      expect(ids((await test.run("list")).payload.prompts)).toEqual(["local-note", "public-saved", "public-unsaved"]);
      const historical = await test.run("search", "nebula", "--local", "--limit", "20");
      expect(ids(historical.payload.results)).toEqual(expect.arrayContaining(["mine-only", "foreign-pack-only", "local-note"]));
      expect((await test.run("sync", "--status")).payload).toMatchObject({ synced: false, promptCount: 0 });
      expect((await test.run("show", "mine-only")).exit).toBe(1);
      expect((await test.run("save", "mine-only")).payload.code).toBe("not_found");
      const saved = await test.run("save", "public-unsaved");
      expect(saved.exit).toBe(0);
      const switched = JSON.parse(readFileSync(test.library, "utf8"));
      expect(switched.account).not.toBe(original.account);
      expect(switched.completeScopes).toEqual([]);
      expect(ids(switched.prompts)).toEqual(["public-unsaved"]);
      expect(switched.prompts.find((prompt: { id: string }) => prompt.id === "public-unsaved").sources).toEqual(["saved"]);
      test.server.stop(true);
      const listed = await test.run("list", "--mine");
      expect(listed.exit).toBe(1);
      expect(listed.payload.code).toBe("offline_scope_unavailable");
      const searched = await test.run("search", "nebula", "--saved");
      expect(searched.exit).toBe(1);
      expect(searched.payload.code).toBe("offline_scope_unavailable");
      expect((await test.run("search", "nebula", "--local")).exit).toBe(0);

      // Switching back while offline restores the complete first account, without a resync.
      test.env.JFP_TOKEN = "integration-token";
      const restored = await test.run("list", "--saved");
      expect(restored.payload.offline).toBe(true);
      expect(ids(restored.payload.prompts)).toEqual(["mine-saved", "public-saved", "saved-private"]);
      expect((await test.run("show", "mine-only")).exit).toBe(0);
      const status = (await test.run("sync", "--status")).payload;
      expect(status).toMatchObject({ synced: true, promptCount: 5, lastSync: original.lastSync });
      expect(JSON.parse(readFileSync(status.libraryPath, "utf8")).account).toBe(original.account);
    } finally {
      test.server.stop(true);
    }
  }, 15000);

  it("binds credential-backed scopes to user_id while permitting access-token rotation for the same user", async () => {
    const test = fixture();
    const credentials = {
      access_token: "integration-token",
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      email: "scope@example.com", tier: "premium", user_id: "account-one",
    };
    try {
      delete test.env.JFP_TOKEN;
      writeFileSync(join(test.config, "credentials.json"), JSON.stringify(credentials));
      expect((await test.run("sync")).exit).toBe(0);
      test.server.stop(true);
      writeFileSync(join(test.config, "credentials.json"), JSON.stringify({ ...credentials, access_token: "rotated-token" }));
      const rotated = await test.run("list", "--mine");
      expect(rotated.exit).toBe(0);
      expect(rotated.payload.offline).toBe(true);
      expect(ids(rotated.payload.prompts)).toEqual(["mine-only", "mine-saved"]);
      writeFileSync(join(test.config, "credentials.json"), JSON.stringify({ ...credentials, user_id: "account-two" }));
      const other = await test.run("list", "--mine");
      expect(other.exit).toBe(1);
      expect(other.payload.code).toBe("offline_scope_unavailable");
      const defaultSearch = await test.run("search", "nebula", "--limit", "20");
      expect(defaultSearch.exit).toBe(0);
      expect(ids(defaultSearch.payload.results)).toEqual(["public-saved", "public-unsaved"]);
      expect(defaultSearch.payload.warning).toContain("jfp sync");
      expect((await test.run("search", "nebula", "--all")).payload.code).toBe("offline_scope_unavailable");
      expect(ids((await test.run("search", "nebula", "--local", "--limit", "20")).payload.results)).toContain("mine-only");
    } finally {
      test.server.stop(true);
    }
  }, 15000);

});

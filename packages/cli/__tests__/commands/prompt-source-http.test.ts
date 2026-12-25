import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPrompt } from "@jeffreysprompts/core/prompts";

const userId = "a1111111-1111-4111-8111-111111111111";
const premiumId = "b2222222-2222-4222-8222-222222222222";
const secondUserId = "c3333333-3333-4333-8333-333333333333";
const date = "2026-12-14T12:00:00.000Z";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "jfp-prompt-source-"));
  const config = join(root, ".config", "jfp");
  const local = join(config, "local");
  mkdirSync(local, { recursive: true });
  const published = { ...getPrompt("idea-wizard")!, id: "published-review", title: "Published nebula review",
    content: "Published nebula review for {{PROJECT}}.", variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }] };
  const shadow = { ...published, title: "Scratchpad override", content: "Local shadow for {{PROJECT}}." };
  writeFileSync(join(config, "registry.json"), JSON.stringify({ prompts: [published], bundles: [], workflows: [] }));
  writeFileSync(join(config, "config.json"), JSON.stringify({ registry: { autoRefresh: false }, updates: { autoCheck: false } }));
  writeFileSync(join(local, "shadow.json"), JSON.stringify([shadow, { ...shadow, id: "local-only" }]));
  const detail = (id: string, source: "user" | "premium") => ({
    id, source, title: "Nebula account review", content: `Fresh ${source} nebula review for {{PROJECT}}.`,
    category: "workflow", tags: ["nebula"], author: "Account author", version: "2.0.0", created: "2026-12-14",
    updatedAt: date, metadata: { variables: published.variables },
  });
  const state = {
    documents: new Map([[userId, detail(userId, "user")], [premiumId, detail(premiumId, "premium")],
      [secondUserId, detail(secondUserId, "user")]]),
    status: 200,
    libraryStatus: 200,
    reply: undefined as unknown,
    onDetail: undefined as undefined | ((id: string) => void),
    onLibrary: undefined as undefined | (() => void),
    requests: [] as { path: string; source: string | null; authorization: string | null }[],
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    state.requests.push({ path: url.pathname, source: url.searchParams.get("source"), authorization: request.headers.get("authorization") });
    if (request.headers.get("authorization") !== "Bearer source-test-token") return Response.json({ error: "Unauthorized" }, { status: 401 });
    if (url.pathname === "/api/cli/prompts") {
      state.onLibrary?.();
      if (state.libraryStatus !== 200) return Response.json({ error: "Unavailable" }, { status: state.libraryStatus });
      const prompts = [...state.documents.values()].map(({ source, ...prompt }) => ({
        ...prompt, source: source === "user" ? "mine" : "pack", sources: [source === "user" ? "mine" : "pack"],
        promptSource: source, saved_at: date,
      }));
      return Response.json({ ok: true, data: { prompts, pagination: { page: 1, limit: 100, total: prompts.length, hasMore: false } } });
    }
    if (url.pathname === "/api/cli/saved") {
      if (request.method === "POST") {
        const body = await request.json() as { promptId: string };
        return Response.json({ ok: true, data: { id: "bookmark", promptId: body.promptId, savedAt: date, tags: [] } }, { status: 201 });
      }
      return Response.json({ ok: true, data: { saved: [{
        id: "public-bookmark", promptId: published.id, prompt: null, savedAt: date, tags: [],
      }], pagination: { page: 1, limit: 100, total: 1, hasMore: false } } });
    }
    if (url.pathname.startsWith("/api/cli/prompts/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/cli/prompts/".length));
      state.onDetail?.(id);
      if (state.status !== 200) return Response.json({ error: "Unavailable" }, { status: state.status });
      if (state.reply !== undefined) return Response.json({ ok: true, data: state.reply });
      const prompt = state.documents.get(id);
      if (!prompt || (url.searchParams.has("source") && url.searchParams.get("source") !== prompt.source)) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      return Response.json({ ok: true, data: { prompt } });
    }
    return Response.json({ error: "Unexpected request" }, { status: 404 });
  } });
  const env = { ...process.env, JFP_HOME: root, XDG_CONFIG_HOME: join(root, ".config"),
    JFP_TOKEN: "source-test-token", JFP_PREMIUM_API_URL: new URL("api", server.url).href,
    JFP_REGISTRY_URL: new URL("unexpected-registry", server.url).href };
  async function run(...args: string[]) {
    const child = Bun.spawn([process.execPath, "jfp.ts", ...args, "--json"], {
      cwd: join(import.meta.dir, "../../../.."), env, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(stderr).toBe("");
    return { exit, payload: JSON.parse(stdout) };
  }
  return { root, config, local, published, shadow, state, server, env, run,
    library: join(config, "library", "prompts.json") };
}

describe("Bun source selection through actual CLI and HTTP boundaries", () => {
  it("preserves fresh account discovery through show, render, copy fallback and prepared export", async () => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      test.state.documents.get(userId)!.content = "Current nebula release for {{PROJECT}}.";
      const found = await test.run("search", "nebula", "--mine");
      const hit = found.payload.results.find((row: { id: string }) => row.id === userId);
      expect(hit.promptSource).toBe("user");
      const select = [userId.toUpperCase(), "--prompt-source", hit.promptSource];
      expect((await test.run("show", ...select)).payload.content).toBe("Current nebula release for {{PROJECT}}.");
      expect((await test.run("show", userId)).payload.content).toBe("Current nebula release for {{PROJECT}}.");
      const rendered = await test.run("render", ...select, "--PROJECT=Atlas");
      expect(rendered.exit).toBe(0);
      expect(rendered.payload.rendered).toBe("Current nebula release for Atlas.");
      const originalPath = test.env.PATH;
      test.env.PATH = "/nonexistent";
      const copied = await test.run("copy", ...select, "--PROJECT=Atlas");
      test.env.PATH = originalPath;
      expect(copied.payload.error).toBe("clipboard_failed");
      expect(copied.payload.fallback).toBe("Current nebula release for Atlas.");
      const inputs = join(test.root, "inputs.json");
      writeFileSync(inputs, JSON.stringify({ variables: { PROJECT: "Atlas" } }));
      const exported = await test.run("export", ...select, "--inputs", inputs, "--stdout");
      expect(exported.exit).toBe(0);
      expect(exported.payload.exported[0].content).toContain("Current nebula release for Atlas.");
      const cache = await test.run("show", userId, "--prompt-source", "cache");
      expect(cache.payload.content).toBe("Fresh user nebula review for {{PROJECT}}.");
      expect(test.state.requests.filter(request => request.path.endsWith(userId)).every(request => request.source === "user")).toBe(true);
    } finally { test.server.stop(true); }
  }, 30000);

  it("keeps published bookmarks separate from local overrides in discovery, save, sync and export", async () => {
    const test = fixture();
    try {
      const saved = await test.run("list", "--saved");
      expect(saved.payload.prompts[0]).toMatchObject({ title: test.published.title, promptSource: "registry" });
      const hit = (await test.run("search", "nebula", "--saved")).payload.results[0];
      expect(hit).toMatchObject({ id: test.published.id, promptSource: "registry" });
      expect((await test.run("save", test.published.id)).exit).toBe(0);
      expect(JSON.parse(readFileSync(test.library, "utf8")).prompts[0]).toMatchObject({ content: test.published.content, promptSource: "registry" });
      expect((await test.run("sync")).exit).toBe(0);
      expect(JSON.parse(readFileSync(test.library, "utf8")).prompts.find((row: { id: string }) => row.id === test.published.id).content).toBe(test.published.content);
      expect((await test.run("show", hit.id, "--prompt-source", hit.promptSource)).payload.content).toBe(test.published.content);
      expect((await test.run("show", hit.id, "--prompt-source", "local")).payload.content).toBe(test.shadow.content);
      expect((await test.run("show", hit.id)).payload.content).toBe(test.shadow.content);
      for (const command of ["render", "copy"]) {
        const originalPath = test.env.PATH;
        if (command === "copy") test.env.PATH = "/nonexistent";
        const result = await test.run(command, hit.id, "--prompt-source", "registry", "--PROJECT=Atlas");
        test.env.PATH = originalPath;
        expect(result.payload.rendered ?? result.payload.fallback).toBe("Published nebula review for Atlas.");
      }
      const exported = await test.run("export", hit.id, "--prompt-source", "registry", "--stdout");
      expect(exported.payload.exported[0].content).toContain(test.published.content);
      expect(exported.payload.exported[0].content).not.toContain("Local shadow");
      const before = test.state.requests.length;
      const unavailable = await test.run("save", "local-only");
      expect(unavailable.exit).toBe(1);
      expect(test.state.requests.slice(before).map(request => request.path)).toEqual(["/api/cli/prompts/local-only"]);
      expect(JSON.parse(readFileSync(test.library, "utf8")).prompts.some((prompt: { id: string }) => prompt.id === "local-only")).toBe(false);
    } finally { test.server.stop(true); }
  }, 30000);

  it("does not let a local UUID override an explicit account source", async () => {
    const test = fixture();
    try {
      writeFileSync(join(test.local, "account-shadow.json"), JSON.stringify({ ...test.shadow, id: userId }));
      expect((await test.run("show", userId)).payload.content).toBe(test.shadow.content);
      expect((await test.run("show", userId, "--prompt-source", "user")).payload.content).toBe(test.state.documents.get(userId)!.content);
      expect((await test.run("show", userId, "--prompt-source", "registry")).exit).toBe(1);
    } finally { test.server.stop(true); }
  }, 30000);

  it("never retries another source after an explicit miss or failed authorization", async () => {
    const test = fixture();
    try {
      const explicit = await test.run("show", premiumId, "--prompt-source", "user");
      expect(explicit.exit).toBe(1);
      expect(test.state.requests.map(request => request.source)).toEqual(["user"]);
      const fallback = await test.run("show", premiumId);
      expect(fallback.payload.content).toBe(test.state.documents.get(premiumId)!.content);
      expect(test.state.requests.slice(-2).map(request => request.source)).toEqual(["user", "premium"]);
      expect((await test.run("sync")).exit).toBe(0);
      for (const status of [401, 403, 500]) {
        test.state.status = status;
        test.state.requests.length = 0;
        const failed = await test.run("show", userId, "--prompt-source", "user");
        expect(failed.exit).toBe(1);
        expect(failed.payload.content).toBeUndefined();
        expect(test.state.requests).toHaveLength(1);
      }
    } finally { test.server.stop(true); }
  }, 30000);

  it("rejects wrong IDs, sources, incomplete bodies and malformed templates without exposing cached content", async () => {
    const test = fixture();
    try {
      expect((await test.run("sync")).exit).toBe(0);
      const original = test.state.documents.get(userId)!;
      for (const reply of [null, { ...original, id: premiumId }, { ...original, source: "premium" },
        { ...original, source: undefined }, { ...original, content: "" },
        { ...original, metadata: { variables: [{ name: "PROJECT", type: "select", options: "wrong" }] } }]) {
        test.state.reply = reply;
        const result = await test.run("render", userId, "--prompt-source", "user", "--PROJECT=Atlas");
        expect(result.exit).toBe(1);
        expect(result.payload.rendered).toBeUndefined();
        expect(["invalid_response", "prompt_content_missing"]).toContain(result.payload.error);
      }
    } finally { test.server.stop(true); }
  }, 30000);

  it("uses only the selected account's complete cache, with expired credentials and no network", async () => {
    const test = fixture();
    try {
      test.env.JFP_TOKEN = "";
      const credentials = { access_token: "source-test-token", user_id: "owner", email: "owner@example.com", tier: "premium",
        expires_at: new Date(Date.now() + 3600000).toISOString() };
      const path = join(test.config, "credentials.json");
      writeFileSync(path, JSON.stringify(credentials));
      expect((await test.run("sync")).exit).toBe(0);
      writeFileSync(path, JSON.stringify({ ...credentials, expires_at: "2020-01-01T00:00:00Z" }));
      test.state.requests.length = 0;
      const cached = await test.run("show", userId, "--prompt-source", "cache");
      expect(cached.exit).toBe(0);
      expect(cached.payload.content).toBe(test.state.documents.get(userId)!.content);
      expect((await test.run("show", "local-only", "--prompt-source", "cache")).exit).toBe(1);
      expect((await test.run("show", userId, "--prompt-source", "local")).exit).toBe(1);
      test.env.JFP_TOKEN = "different-account";
      expect((await test.run("show", userId, "--prompt-source", "cache")).payload.code).toBe("offline_scope_unavailable");
      expect(test.state.requests).toEqual([]);
    } finally { test.server.stop(true); }
  }, 30000);

  it("rejects invalid selectors, absent authentication and ambiguous bulk selection before HTTP or writes", async () => {
    const test = fixture();
    try {
      const output = join(test.root, "output");
      for (const args of [["show", userId, "--prompt-source", "unknown"],
        ["show", "../../secret", "--prompt-source", "user"],
        ["export", "--all", "--prompt-source", "user"],
        ["export", "--bundle", "getting-started", "--prompt-source", "premium"],
        ["export", "--workflow", "getting-started", "--prompt-source", "cache"]]) {
        const result = await test.run(...args, ...(args[0] === "export" ? ["--output-dir", output] : []));
        expect(result.exit).toBe(1);
      }
      test.env.JFP_TOKEN = "";
      for (const source of ["user", "premium", "cache"]) {
        const result = await test.run("show", userId, "--prompt-source", source);
        expect(result.exit).toBe(1);
        expect(result.payload.code).toBe("not_authenticated");
      }
      expect(test.state.requests).toEqual([]);
      expect(existsSync(output)).toBe(false);
    } finally { test.server.stop(true); }
  }, 30000);

  it("preflights every account document before writing a bulk export and rejects account changes", async () => {
    const test = fixture();
    try {
      const output = join(test.root, "output");
      const missing = await test.run("export", userId, premiumId, "--prompt-source", "user", "--output-dir", output);
      expect(missing.exit).toBe(1);
      expect(existsSync(output)).toBe(false);
      test.env.JFP_TOKEN = "";
      const credentials = { access_token: "source-test-token", user_id: "owner", email: "owner@example.com", tier: "premium",
        expires_at: new Date(Date.now() + 3600000).toISOString() };
      writeFileSync(join(test.config, "credentials.json"), JSON.stringify(credentials));
      test.state.onDetail = id => {
        if (id === secondUserId) writeFileSync(join(test.config, "credentials.json"), JSON.stringify({ ...credentials, user_id: "other-owner" }));
      };
      const changed = await test.run("export", userId, secondUserId, "--prompt-source", "user", "--output-dir", output);
      expect(changed.exit).toBe(1);
      expect(changed.payload.code).toBe("account_changed");
      expect(existsSync(output)).toBe(false);
    } finally { test.server.stop(true); }
  }, 30000);

  it("never switches to a replacement account's snapshot after a failed discovery request", async () => {
    const test = fixture();
    try {
      test.env.JFP_TOKEN = "";
      const first = { access_token: "source-test-token", user_id: "first-owner", email: "first@example.com", tier: "premium",
        expires_at: new Date(Date.now() + 3600000).toISOString() };
      const second = { ...first, user_id: "second-owner", email: "second@example.com" };
      const credentials = join(test.config, "credentials.json");
      writeFileSync(credentials, JSON.stringify(first));
      expect((await test.run("sync")).exit).toBe(0);
      writeFileSync(credentials, JSON.stringify(second));
      test.state.documents.get(userId)!.content = "Other account private nebula document.";
      expect((await test.run("sync")).exit).toBe(0);
      test.state.libraryStatus = 503;
      test.state.onLibrary = () => writeFileSync(credentials, JSON.stringify(second));
      for (const command of [["list", "--mine"], ["search", "nebula", "--mine"]]) {
        writeFileSync(credentials, JSON.stringify(first));
        const result = await test.run(...command);
        expect(result.exit).toBe(1);
        expect(result.payload.code).toBe("account_changed");
        expect(result.payload.prompts).toBeUndefined();
        expect(result.payload.results).toBeUndefined();
        expect(JSON.stringify(result.payload)).not.toContain("Other account private");
      }
    } finally { test.server.stop(true); }
  }, 30000);

  it("rejects unsafe account origins before sending credentials", async () => {
    const test = fixture();
    try {
      for (const origin of ["http://example.invalid/api", "https://user:password@example.invalid/api", "https://example.invalid/api?redirect=other"]) {
        test.env.JFP_PREMIUM_API_URL = origin;
        const result = await test.run("show", userId, "--prompt-source", "user");
        expect(result.exit).toBe(1);
        expect(result.payload.code).toBe("invalid_url");
      }
      expect(test.state.requests).toEqual([]);
    } finally { test.server.stop(true); }
  }, 30000);

  it("never reads account-authored default paths but accepts an explicitly supplied file", async () => {
    const test = fixture();
    try {
      const secret = join(test.root, "context.txt");
      writeFileSync(secret, "Explicit local context");
      test.state.reply = { ...test.state.documents.get(userId), content: "Review {{FILE}}", metadata: {
        variables: [{ name: "FILE", label: "File", type: "file", required: true, default: secret }],
      } };
      const missing = await test.run("render", userId, "--prompt-source", "user");
      expect(missing.payload.error).toBe("missing_variables");
      expect(JSON.stringify(missing.payload)).not.toContain("Explicit local context");
      const prepared = await test.run("render", userId, "--prompt-source", "user", `--FILE=${secret}`);
      expect(prepared.payload.rendered).toBe("Review Explicit local context");
      test.state.reply = { ...(test.state.reply as object), id: "legacy-template", source: undefined };
      const legacy = await test.run("render", "legacy-template");
      expect(legacy.payload.error).toBe("missing_variables");
      expect(JSON.stringify(legacy.payload)).not.toContain("Explicit local context");
    } finally { test.server.stop(true); }
  }, 30000);
});

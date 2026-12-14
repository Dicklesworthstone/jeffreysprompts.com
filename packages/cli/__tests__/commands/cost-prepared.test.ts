import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getPrompt, type Prompt } from "@jeffreysprompts/core/prompts";
import { libraryAccountFingerprint, writeOfflineLibrarySnapshot } from "../../src/lib/offline";

const projectRoot = resolve(import.meta.dir, "../../../..");
const collisionId = "a1111111-1111-4111-8111-111111111111";
const date = "2026-12-14T12:00:00.000Z";
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function prompt(id: string, content: string, variables: Prompt["variables"] = []): Prompt {
  return { ...getPrompt("idea-wizard")!, id, title: "Cost fixture " + id, content, variables, estimatedTokens: 9999 };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "jfp-cost-prepared-"));
  const configDir = join(root, ".config", "jfp");
  const local = join(configDir, "local");
  mkdirSync(local, { recursive: true });
  const file = join(root, "notes.txt");
  writeFileSync(file, "File content with 🪐 and a literal {{TARGET}}.");
  const variables: Prompt["variables"] = [{ name: "TARGET", label: "Target", type: "text", required: true }];
  const published = prompt(collisionId, "Public review for {{TARGET}}.", variables);
  const shadow = prompt(collisionId, "Local working review with a different length for {{TARGET}}.", variables);
  const prepared = prompt("prepared-review", "Review {{TARGET}} at {{LEVEL}}.\n{{FILE}}\nRoot: {{CWD}}", [
    { name: "TARGET", label: "Target", type: "text", required: true, default: "Authored target" },
    { name: "LEVEL", label: "Level", type: "select", options: ["quick", "deep"], default: "quick" },
    { name: "FILE", label: "File", type: "file", required: true, default: file },
  ]);
  const catalog = [published, prepared, prompt("missing-input", "Review {{UNDECLARED}}."),
    prompt("plain-review", "An unchanged plain prompt.")];
  writeFileSync(join(configDir, "registry.json"), JSON.stringify({ prompts: catalog, bundles: [], workflows: [] }));
  writeFileSync(join(local, "shadow.json"), JSON.stringify(shadow));
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    registry: { autoRefresh: false }, updates: { autoCheck: false },
  }));
  const credentials = {
    access_token: "cost-access-original", user_id: "cost-owner", email: "owner@example.com", tier: "premium",
    expires_at: "2099-01-01T00:00:00Z",
  };
  const credentialsPath = join(configDir, "credentials.json");
  writeFileSync(credentialsPath, JSON.stringify(credentials));
  const details = {
    user: { ...prompt(collisionId, "Private authored review for {{TARGET}}.", variables), source: "user", updatedAt: date },
    premium: { ...prompt(collisionId, "Premium pack review of {{TARGET}}.", variables), source: "premium", updatedAt: date },
  };
  const state = {
    status: 200,
    reply: undefined as unknown,
    onDetail: undefined as undefined | (() => void),
    requests: [] as { path: string; source: string | null; authorization: string | null }[],
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    state.requests.push({ path: url.pathname, source: url.searchParams.get("source"), authorization: request.headers.get("authorization") });
    if (url.pathname !== `/api/cli/prompts/${collisionId}`) return Response.json({ error: "Not found" }, { status: 404 });
    state.onDetail?.();
    if (state.status !== 200) return Response.json({ error: "Unavailable" }, { status: state.status });
    if (state.reply !== undefined) return Response.json({ ok: true, data: state.reply });
    const source = url.searchParams.get("source");
    const selected = source === "user" || source === "premium" ? details[source] : undefined;
    return selected ? Response.json({ ok: true, data: { prompt: selected } }) : Response.json({ error: "Not found" }, { status: 404 });
  } });
  servers.push(server);
  const env: NodeJS.ProcessEnv = {
    ...process.env, JFP_HOME: root, XDG_CONFIG_HOME: join(root, ".config"),
    JFP_PREMIUM_API_URL: new URL("api", server.url).href,
    JFP_REGISTRY_URL: new URL("unexpected-registry", server.url).href,
    NO_COLOR: "1", NO_PROXY: "127.0.0.1,localhost",
  };
  delete env.JFP_TOKEN;
  delete env.JFP_DEBUG;
  const cached = prompt(collisionId, "Previously synced private review for {{TARGET}}.", variables);
  writeOfflineLibrarySnapshot({
    schemaVersion: 2, lastSync: date, completeScopes: ["mine", "saved", "pack"],
    account: libraryAccountFingerprint("user:cost-owner", env),
    prompts: [{ ...cached, sources: ["mine"], promptSource: "user", saved_at: date }],
  }, env);

  async function run(command: "cost" | "render", args: string[], input = "") {
    const child = Bun.spawn([process.execPath, join(projectRoot, "jfp.ts"), command, ...args, "--json"], {
      cwd: projectRoot, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    child.stdin.write(input);
    child.stdin.end();
    const watchdog = setTimeout(() => child.kill(), 15_000);
    try {
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(stderr).toBe("");
      expect(stdout).not.toContain("cost-access-original");
      if (command === "cost") {
        expect(stdout).not.toContain("File content with");
        expect(stdout).not.toContain("Private authored review for");
      }
      return { status, payload: JSON.parse(stdout), stdout };
    } finally {
      clearTimeout(watchdog);
      if (child.exitCode === null) child.kill();
    }
  }
  return { root, configDir, file, env, catalog, published, shadow, cached, details, state, credentials, credentialsPath, run };
}

describe("cost estimates for prepared prompts through the actual CLI", () => {
  it("counts typed variables, authored defaults, dynamic defaults and literal file contents", async () => {
    const f = fixture();
    const args = ["prepared-review", "--prompt-source", "registry", "--TARGET=0012\nnext", "--LEVEL=deep"];
    const expected = `Review 0012\nnext at deep.\nFile content with 🪐 and a literal {{TARGET}}.\nRoot: ${projectRoot}`;
    const rendered = await f.run("render", args);
    expect(rendered.payload.rendered).toBe(expected);
    const result = await f.run("cost", [...args, "--output-tokens", "120"]);
    expect(result.status).toBe(0);
    expect(result.payload.tokens).toEqual({ input: Math.ceil(expected.length / 4), output: 120, total: Math.ceil(expected.length / 4) + 120, source: "heuristic" });
    expect(result.payload.preparation).toEqual({ mode: "rendered", characters: expected.length, variables: ["TARGET", "LEVEL", "FILE", "CWD"] });
    expect(result.payload.prompt).toMatchObject({ id: "prepared-review", source: "local", promptSource: "registry" });
    expect(result.stdout).not.toContain("0012");
    expect(result.payload.rendered).toBeUndefined();

    const defaults = await f.run("cost", ["prepared-review", "--TARGET=", "--LEVEL="]);
    const authored = `Review Authored target at quick.\nFile content with 🪐 and a literal {{TARGET}}.\nRoot: ${projectRoot}`;
    expect(defaults.payload.tokens.input).toBe(Math.ceil(authored.length / 4));
    expect(defaults.payload.preparation.mode).toBe("rendered");
  });

  it("counts bounded file context and the exact UTF-8 truncation note used by render", async () => {
    const f = fixture();
    const path = join(f.root, "context.txt");
    writeFileSync(path, "🪐🪐abc");
    const args = ["plain-review", "--context", path, "--max-context", "5"];
    const expected = `An unchanged plain prompt.\n\n---\n\n## Context\n\n🪐\n\n[Context from ${path} truncated to 5 bytes]`;
    expect((await f.run("render", args)).payload.rendered).toBe(expected);
    const result = await f.run("cost", args);
    expect(result.status).toBe(0);
    expect(result.payload.tokens.input).toBe(Math.ceil(expected.length / 4));
    expect(result.payload.preparation.context).toEqual({ source: "file", characters: 2, bytes: 4, truncated: true, maxBytes: 5 });
    expect(result.stdout).not.toContain(path);
  });

  it("counts piped context and supports a zero-byte context limit", async () => {
    const f = fixture();
    const result = await f.run("cost", ["plain-review", "--stdin"], "Input 🪐\n");
    const expected = "An unchanged plain prompt.\n\n---\n\n## Context\n\nInput 🪐\n";
    expect(result.payload.tokens.input).toBe(Math.ceil(expected.trim().length / 4));
    expect(result.payload.preparation.context).toMatchObject({ source: "stdin", bytes: 11, truncated: false });
    const bounded = await f.run("cost", ["plain-review", "--stdin", "--max-context", "0"], "discarded input");
    const boundedText = "An unchanged plain prompt.\n\n---\n\n## Context\n\n\n\n[Context truncated to 0 bytes]";
    expect(bounded.payload.tokens.input).toBe(Math.ceil(boundedText.length / 4));
    expect(bounded.payload.preparation.context).toMatchObject({ bytes: 0, characters: 0, truncated: true });
  });

  it("rejects unfinished or invalid templates even when token counts are overridden", async () => {
    const f = fixture();
    for (const [args, code] of [
      [["missing-input"], "missing_variables"],
      [["missing-input", "--input-tokens", "1"], "missing_variables"],
      [["missing-input", "--fill"], "interactive_required"],
      [["prepared-review", "--LEVEL=invalid"], "invalid_variables"],
      [["prepared-review", "--FILE=" + join(f.root, "missing.txt")], "variable_error"],
      [["plain-review", "--stdin", "--context", f.file], "invalid_context"],
      [["plain-review", "--context", f.root], "read_error"],
      [["plain-review", "--max-context=-1"], "invalid_max_context"],
    ] as Array<[string[], string]>) {
      const result = await f.run("cost", args);
      expect(result.status).not.toBe(0);
      expect(result.payload.code).toBe(code);
      expect(result.payload.cost).toBeUndefined();
      expect(result.payload.tokens).toBeUndefined();
    }
    const empty = await f.run("cost", ["missing-input", "--UNDECLARED="]);
    expect(empty.status).toBe(0);
    expect(empty.payload.tokens.input).toBe(2); // "Review ." has eight UTF-16 code units.
  });

  it("preserves declared estimates and explicit overrides, with their provenance", async () => {
    const f = fixture();
    const plain = await f.run("cost", ["plain-review"]);
    expect(plain.payload.tokens).toMatchObject({ input: 9999, source: "declared" });
    expect(plain.payload.preparation.mode).toBe("template");
    const overridden = await f.run("cost", ["prepared-review", "--input-tokens", "42", "--output-tokens", "100", "--model", "custom", "--price-in", "1", "--price-out", "2"]);
    expect(overridden.payload.tokens).toEqual({ input: 42, output: 100, total: 142, source: "override" });
    expect(overridden.payload.cost.total).toBe(0.242);
    expect(overridden.payload.preparation.mode).toBe("rendered");
  });

  it("estimates exactly the chosen public, local, account or cache document despite colliding IDs", async () => {
    const f = fixture();
    for (const [source, content, origin] of [
      ["registry", f.published.content, "local"], ["local", f.shadow.content, "local"],
      ["user", f.details.user.content, "api"], ["premium", f.details.premium.content, "api"],
      ["cache", f.cached.content, "offline"],
    ]) {
      const before = f.state.requests.length;
      const result = await f.run("cost", [collisionId.toUpperCase(), "--prompt-source", source, "--TARGET=Atlas"]);
      expect(result.status).toBe(0);
      const prepared = content.replace("{{TARGET}}", "Atlas");
      expect(result.payload.tokens.input).toBe(Math.ceil(prepared.length / 4));
      expect(result.payload.prompt).toMatchObject({ id: collisionId, source: origin, promptSource: source });
      if (source === "user" || source === "premium") {
        expect(f.state.requests.slice(before)).toEqual([{ path: `/api/cli/prompts/${collisionId}`, source, authorization: "Bearer cost-access-original" }]);
      } else expect(f.state.requests.length).toBe(before);
    }
  });

  it("rejects failed exact lookups and wrong-source replies without using an available local or cached body", async () => {
    const f = fixture();
    for (const status of [404, 403, 500]) {
      f.state.status = status;
      f.state.requests.length = 0;
      const result = await f.run("cost", [collisionId, "--prompt-source", "user", "--TARGET=Atlas"]);
      expect(result.status).toBe(1);
      expect(result.payload.cost).toBeUndefined();
      expect(f.state.requests).toHaveLength(1);
      expect(f.state.requests[0].source).toBe("user");
    }
    f.state.status = 200;
    f.state.reply = { prompt: f.details.premium };
    const wrong = await f.run("cost", [collisionId, "--prompt-source", "user", "--TARGET=Atlas"]);
    expect(wrong.status).toBe(1);
    expect(wrong.payload.code).toBe("invalid_response");
    expect(wrong.payload.cost).toBeUndefined();
  });

  it("requires explicit host-file input for an account-authored file variable", async () => {
    const f = fixture();
    f.state.reply = { prompt: {
      ...f.details.user, content: "Review {{FILE}}.", variables: undefined,
      metadata: { variables: [{ name: "FILE", label: "File", type: "file", required: true, default: f.file }] },
    } };
    const missing = await f.run("cost", [collisionId, "--prompt-source", "user"]);
    expect(missing.status).toBe(1);
    expect(missing.payload.code).toBe("missing_variables");
    const explicit = await f.run("cost", [collisionId, "--prompt-source", "user", "--FILE=" + f.file]);
    const expected = "Review File content with 🪐 and a literal {{TARGET}}..";
    expect(explicit.status).toBe(0);
    expect(explicit.payload.tokens.input).toBe(Math.ceil(expected.length / 4));
    expect(explicit.stdout).not.toContain(f.file);
  });

  it("rechecks account, token, expiry and entitlement before publishing or logging an estimate", async () => {
    const f = fixture();
    writeFileSync(join(f.configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false }, updates: { autoCheck: false },
      budgets: { perRunCapUsd: 0.000001, alertsEnabled: true },
    }));
    for (const [change, code] of [
      [{ user_id: "new-owner" }, "account_changed"],
      [{ access_token: "new-session-token" }, "session_changed"],
      [{ expires_at: "2000-01-01T00:00:00Z" }, "session_expired"],
      [{ tier: "free" }, "premium_required"],
    ] as Array<[Record<string, string>, string]>) {
      writeFileSync(f.credentialsPath, JSON.stringify(f.credentials));
      f.state.onDetail = () => writeFileSync(f.credentialsPath, JSON.stringify({ ...f.credentials, ...change }));
      const result = await f.run("cost", [collisionId, "--prompt-source", "user", "--TARGET=Atlas", "--input-tokens", "100"]);
      expect(result.status).toBe(1);
      expect(result.payload.code).toBe(code);
      expect(result.payload.cost).toBeUndefined();
      expect(existsSync(join(f.configDir, "budget-alerts.jsonl"))).toBe(false);
    }
  });

  it("does not borrow stored Premium entitlement for a different environment token", async () => {
    const f = fixture();
    f.env.JFP_TOKEN = "unrelated-environment-token";
    const result = await f.run("cost", [collisionId, "--prompt-source", "user", "--TARGET=Atlas"]);
    expect(result.status).toBe(1);
    expect(result.payload.code).toBe("premium_required");
    expect(f.state.requests).toEqual([]);
    expect((await f.run("cost", ["--list-models"])).status).toBe(0);
  });

  it("logs rendered estimates in the selected profile without recording variable or context contents", async () => {
    const f = fixture();
    writeFileSync(join(f.configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false }, updates: { autoCheck: false },
      budgets: { perRunCapUsd: 0.000001, alertsEnabled: true },
    }));
    const result = await f.run("cost", ["prepared-review", "--context", f.file, "--model", "custom", "--price-in", "1", "--price-out", "1"]);
    expect(result.status).toBe(0);
    const alertFile = join(f.configDir, "budget-alerts.jsonl");
    const alerts = readFileSync(alertFile, "utf8");
    expect(JSON.parse(alerts).inputTokens).toBe(result.payload.tokens.input);
    expect(alerts).not.toContain("File content with");
    expect(alerts).not.toContain(f.file);
    const logged = await f.run("cost", ["--alerts"]);
    expect(logged.payload.path).toBe(alertFile);
    expect(logged.payload.count).toBe(1);
  });

  it("rejects inherited model names and overflowing estimates instead of emitting invalid costs", async () => {
    const f = fixture();
    const inherited = await f.run("cost", ["plain-review", "--model", "constructor"]);
    expect(inherited.payload.code).toBe("unknown_model");
    const overflow = await f.run("cost", ["plain-review", "--input-tokens", "1e308", "--price-in", "1e308", "--price-out", "1"]);
    expect(overflow.status).toBe(1);
    expect(overflow.payload.code).toBe("invalid_estimate");
    expect(overflow.payload.cost).toBeUndefined();
  });
});

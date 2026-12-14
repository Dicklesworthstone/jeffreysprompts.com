import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import {
  getCredentialsPath,
  loadCredentials,
  saveCredentials,
  type Credentials,
} from "../../src/lib/credentials";
import {
  getLibraryPath,
  libraryAccountFingerprint,
  writeOfflineLibrarySnapshot,
  type LibrarySource,
  type OfflineLibrarySnapshot,
  type SyncedPrompt,
} from "../../src/lib/offline";

const PROJECT_ROOT = resolve(import.meta.dir, "../../../..");
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function prompt(id: string, tags = ["review"], category: Prompt["category"] = "testing"): Prompt {
  return {
    id,
    title: id,
    description: "Description for " + id,
    tags,
    category,
    content: "Public prompt content for " + id + ".",
    author: "Test Author",
    version: "1.0.0",
    created: "2025-01-01",
  };
}

function interest(
  id: string,
  tags: string[],
  category: Prompt["category"],
  sources: LibrarySource[]
): SyncedPrompt {
  return {
    ...prompt(id, tags, category),
    content: "PRIVATE CONTENT for " + id,
    saved_at: new Date().toISOString(),
    sources,
  };
}

function registryPayload(prompts: Prompt[]) {
  return { schemaVersion: 1, version: "1.0.0", prompts, bundles: [], workflows: [] };
}

function fixture(
  catalog: Prompt[] = [
    prompt("review-match"),
    prompt("automation-match", ["automation"], "automation"),
    prompt("label-match", ["personal-label"], "communication"),
    prompt("pack-match", ["pack"], "workflow"),
  ],
  signedIn = true
) {
  const root = mkdtempSync(join(tmpdir(), "jfp-recommend-"));
  const home = join(root, "home");
  const configDir = join(home, ".config", "jfp");
  mkdirSync(configDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    JFP_HOME: home,
    JFP_PREMIUM_API_URL: "http://127.0.0.1:1/api",
    NO_COLOR: "1",
    NO_PROXY: "127.0.0.1,localhost",
  };
  for (const key of ["XDG_CONFIG_HOME", "JFP_TOKEN", "JFP_REGISTRY_URL", "JFP_CACHE_TTL", "JFP_DEBUG"]) {
    delete env[key];
  }
  const credentials: Credentials = {
    access_token: "recommend-access-original",
    expires_at: "2099-01-01T00:00:00Z",
    email: "reader@example.com",
    tier: "premium",
    user_id: "reader",
  };
  if (signedIn) writeFileSync(getCredentialsPath(env), JSON.stringify(credentials));
  writeFileSync(join(configDir, "registry.json"), JSON.stringify(registryPayload(catalog)));
  const configure = (registry: Record<string, unknown> = {}) => {
    writeFileSync(join(configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false, remote: "http://127.0.0.1:1/registry", ...registry },
      updates: { autoCheck: false },
    }));
  };
  configure();
  return { env, configDir, credentials, catalog, configure };
}

type Fixture = ReturnType<typeof fixture>;

function snapshot(f: Fixture, prompts: SyncedPrompt[], overrides: Partial<OfflineLibrarySnapshot> = {}) {
  writeOfflineLibrarySnapshot({
    schemaVersion: 2,
    prompts,
    completeScopes: ["mine", "saved", "pack"],
    lastSync: new Date().toISOString(),
    account: libraryAccountFingerprint("user:reader", f.env),
    ...overrides,
  }, f.env);
}

function serve(fetch: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(server);
  return server.url.origin;
}

interface CliPayload {
  error?: boolean;
  code?: string;
  hint?: string;
  mode?: string;
  seedId?: string;
  preferences?: { tags?: string[]; excludeCategories?: string[] };
  recommendations?: Array<{ id: string; score: number; reasons: string[]; content?: string }>;
  warning?: string;
  total?: number;
}

async function runCli(env: NodeJS.ProcessEnv, args: string[] = []) {
  const child = Bun.spawn({
    cmd: [process.execPath, "run", join(PROJECT_ROOT, "jfp.ts"), "recommend", ...args, "--json"],
    cwd: PROJECT_ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const watchdog = setTimeout(() => child.kill(), 15_000);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    for (const secret of ["recommend-access", "recommend-refresh", "PRIVATE CONTENT"]) {
      expect(stdout).not.toContain(secret);
      expect(stderr).not.toContain(secret);
    }
    return { status, payload: JSON.parse(stdout) as CliPayload };
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill();
  }
}

function ids(payload: CliPayload): string[] {
  return (payload.recommendations ?? []).map((item) => item.id);
}

describe("recommendCommand", () => {
  it("outputs bounded JSON recommendations without a seed", async () => {
    const { status, payload } = await runCli(fixture().env, ["--limit", "3"]);
    expect(status).toBe(0);
    expect(payload.mode).toBe("featured");
    expect(payload.recommendations!.length).toBeGreaterThan(0);
    expect(payload.recommendations!.length).toBeLessThanOrEqual(3);
    expect(payload.recommendations![0]).toHaveProperty("id");
    expect(payload.recommendations![0]).toHaveProperty("reasons");
    expect(payload.warning).toContain("jfp sync");
  });

  it("returns an error payload and exits for an invalid limit", async () => {
    const { status, payload } = await runCli(fixture().env, ["--limit", "0"]);
    expect(status).toBe(1);
    expect(payload.code).toBe("invalid_limit");
  });

  it("preserves normalized preferences and exclusions without saved prompts", async () => {
    const f = fixture();
    const preferred = await runCli(f.env, ["--prefer-tags", " REVIEW ", "--exclude-categories", "communication"]);
    expect(preferred.status).toBe(0);
    expect(preferred.payload.mode).toBe("for_you");
    expect(ids(preferred.payload)).toEqual(["review-match"]);
    expect(preferred.payload.recommendations![0].reasons).toEqual(["Matches your preferences: review"]);

    const categories = ["ideation", "documentation", "automation", "refactoring",
      "testing", "debugging", "workflow", "communication"];
    const excluded = await runCli(f.env, ["--exclude-categories", categories.join(",")]);
    expect(excluded.status).toBe(0);
    expect(excluded.payload.mode).toBe("for_you");
    expect(excluded.payload.recommendations).toEqual([]);
    expect(excluded.payload.preferences?.excludeCategories).toEqual(categories);
    expect(excluded.payload.warning).toContain("No recommendations matched");
  });

  it("uses saved membership and authored tags, excluding saved and private candidates", async () => {
    const f = fixture([
      prompt("review-match"),
      prompt("saved-public"),
      prompt("owned-match", ["owned"], "automation"),
      prompt("pack-match", ["pack"], "workflow"),
      prompt("label-match", ["personal-label"], "communication"),
    ]);
    snapshot(f, [
      interest("owned-private", ["owned"], "automation", ["mine"]),
      interest("pack-private", ["pack"], "workflow", ["pack"]),
      {
        ...interest("saved-private", ["review"], "testing", ["mine", "pack", "saved"]),
        bookmark: { tags: ["personal-label"], personalRating: 5 },
      },
      interest("saved-public", ["review"], "testing", ["saved"]),
    ]);
    const { status, payload } = await runCli(f.env);
    expect(status).toBe(0);
    expect(payload.mode).toBe("for_you");
    expect(ids(payload)).toEqual(["review-match"]);
    expect(payload.recommendations![0].reasons).toEqual([
      "Because you saved prompts tagged: review",
      "Because you saved prompts in testing",
    ]);
    expect(payload.recommendations![0]).not.toHaveProperty("content");

    const privateSeed = await runCli(f.env, ["saved-private"]);
    expect(privateSeed.status).toBe(1);
    expect(privateSeed.payload.code).toBe("prompt_not_found");
  });

  it("decays by save time rather than the prompt publication date", async () => {
    const f = fixture();
    snapshot(f, [
      { ...interest("recent-save", ["review"], "testing", ["saved"]), created: "2000-01-01" },
      {
        ...interest("old-save", ["automation"], "automation", ["saved"]),
        created: "2099-01-01",
        saved_at: new Date(Date.now() - 84 * 86_400_000).toISOString(),
      },
    ]);
    const { status, payload } = await runCli(f.env);
    expect(status).toBe(0);
    expect(ids(payload)).toEqual(["review-match", "automation-match"]);
    const [recent, old] = payload.recommendations!;
    expect(recent!.score).toBeGreaterThan(old!.score * 10);
  });

  for (const kind of ["legacy array", "unbound snapshot", "incomplete saved scope", "another account"] as const) {
    it("ignores non-authoritative history: " + kind, async () => {
      const f = fixture([prompt("public-discovery", ["unrelated"], "ideation")]);
      const saved = interest("private-saved", ["unrelated"], "ideation", ["saved"]);
      const history: OfflineLibrarySnapshot = {
        schemaVersion: 2,
        prompts: [saved],
        completeScopes: ["saved"],
        lastSync: new Date().toISOString(),
        account: libraryAccountFingerprint("user:reader", f.env),
      };
      if (kind === "unbound snapshot") delete history.account;
      if (kind === "incomplete saved scope") history.completeScopes = ["mine"];
      if (kind === "another account") history.account = libraryAccountFingerprint("user:someone-else", f.env);
      mkdirSync(join(f.configDir, "library"), { recursive: true });
      writeFileSync(getLibraryPath(f.env), JSON.stringify(kind === "legacy array" ? [saved] : history));
      const { status, payload } = await runCli(f.env);
      expect(status).toBe(0);
      expect(payload.mode).toBe("featured");
      expect(ids(payload)).toEqual(["public-discovery"]);
      expect(payload.warning).toContain("jfp sync");
    });
  }

  it("distinguishes a complete empty saved scope from missing history", async () => {
    const f = fixture([prompt("public-discovery")]);
    snapshot(f, [
      interest("private-owned", ["review"], "testing", ["mine"]),
      interest("private-pack", ["review"], "testing", ["pack"]),
    ]);
    const { status, payload } = await runCli(f.env);
    expect(status).toBe(0);
    expect(payload.mode).toBe("featured");
    expect(ids(payload)).toEqual(["public-discovery"]);
    expect(payload.warning).toContain("No saved prompts found");
  });

  it("selects account archives across login changes and token rotation, bound to the API", async () => {
    const f = fixture();
    snapshot(f, [interest("reader-save", ["review"], "testing", ["saved"])]);
    const second: Credentials = { ...f.credentials, user_id: "second-reader", access_token: "recommend-access-second" };
    await saveCredentials(second, f.env);
    snapshot(f, [interest("second-save", ["automation"], "automation", ["saved"])], {
      account: libraryAccountFingerprint("user:second-reader", f.env),
    });
    const secondResult = await runCli(f.env);
    expect(secondResult.status).toBe(0);
    expect(ids(secondResult.payload)).toEqual(["automation-match"]);

    await saveCredentials({ ...f.credentials, access_token: "recommend-access-rotated" }, f.env);
    const originalResult = await runCli(f.env);
    expect(originalResult.status).toBe(0);
    expect(ids(originalResult.payload)).toEqual(["review-match"]);

    f.env.JFP_PREMIUM_API_URL = "http://127.0.0.1:2/api";
    const differentApi = await runCli(f.env);
    expect(differentApi.status).toBe(0);
    expect(differentApi.payload.mode).toBe("featured");
    expect(differentApi.payload.warning).toContain("jfp sync");
  });

  it("requires active stored Premium credentials without borrowing them for an environment token", async () => {
    const anonymous = await runCli(fixture(undefined, false).env);
    expect(anonymous.status).toBe(1);
    expect(anonymous.payload.code).toBe("not_authenticated");

    const f = fixture();
    await saveCredentials({ ...f.credentials, tier: "free" }, f.env);
    const free = await runCli(f.env);
    expect(free.status).toBe(1);
    expect(free.payload.code).toBe("premium_required");

    await saveCredentials({ ...f.credentials, expires_at: "2000-01-01T00:00:00Z" }, f.env);
    const expired = await runCli(f.env);
    expect(expired.status).toBe(1);
    expect(expired.payload.code).toBe("not_authenticated");

    await saveCredentials(f.credentials, f.env);
    const original = readFileSync(getCredentialsPath(f.env), "utf-8");
    f.env.JFP_TOKEN = "recommend-access-environment";
    const environment = await runCli(f.env);
    expect(environment.status).toBe(1);
    expect(environment.payload.code).toBe("premium_required");
    expect(environment.payload.hint).toContain("Unset JFP_TOKEN");
    expect(readFileSync(getCredentialsPath(f.env), "utf-8")).toBe(original);
  });

  it("preserves public related ranking and the ignored-preferences warning", async () => {
    const f = fixture([
      prompt("seed", ["review", "code"]),
      { ...prompt("strong", ["review", "code"]), featured: true },
      prompt("partial", ["review"], "workflow"),
    ]);
    const { status, payload } = await runCli(f.env, ["seed", "--exclude-tags", "review", "--limit", "2"]);
    expect(status).toBe(0);
    expect(payload.mode).toBe("related");
    expect(payload.seedId).toBe("seed");
    expect(ids(payload)).toEqual(["strong", "partial"]);
    expect(payload.recommendations![0].reasons).toContain("Similar tags: review, code");
    expect(payload.warning).toContain("ignored");
  });

  const sessionChanges: Array<{
    label: string;
    replacement: Partial<Credentials>;
    code: string;
  }> = [
    { label: "account switch", replacement: { user_id: "another-reader", access_token: "recommend-access-other" }, code: "session_changed" },
    { label: "same-account token replacement", replacement: { access_token: "recommend-access-other" }, code: "session_changed" },
    { label: "subscription downgrade", replacement: { tier: "free" }, code: "premium_required" },
    { label: "session expiry", replacement: { expires_at: "2000-01-01T00:00:00Z" }, code: "session_expired" },
  ];
  for (const scenario of sessionChanges) {
    it("does not publish old-session recommendations after " + scenario.label + " during HTTP", async () => {
      const f = fixture();
      snapshot(f, [interest("reader-save", ["review"], "testing", ["saved"])]);
      const replacement: Credentials = { ...f.credentials, ...scenario.replacement };
      let requests = 0;
      const base = serve(async (request) => {
        requests += 1;
        expect(new URL(request.url).pathname).toBe("/registry");
        await saveCredentials(replacement, f.env);
        return Response.json(registryPayload(f.catalog));
      });
      f.configure({
        remote: base + "/registry",
        cachePath: join(f.configDir, "uncached-registry.json"),
        autoRefresh: true,
        timeoutMs: 5000,
      });
      const { status, payload } = await runCli(f.env);
      expect(status).toBe(1);
      expect(payload.code).toBe(scenario.code);
      expect(payload).not.toHaveProperty("recommendations");
      expect(requests).toBe(1);
      expect(await loadCredentials(f.env)).toEqual(replacement);
    });
  }

  for (const replacedDuringRefresh of [false, true]) {
    it(replacedDuringRefresh
      ? "preserves a different login arriving while a token refresh is in flight"
      : "uses a guarded same-account refresh before reading saved interests", async () => {
      const f = fixture();
      const rotated: Credentials = {
        ...f.credentials,
        access_token: "recommend-access-refreshed",
        refresh_token: "recommend-refresh-next",
      };
      const replacement: Credentials = {
        ...f.credentials,
        user_id: "replacement-reader",
        access_token: "recommend-access-replacement",
      };
      let requests = 0;
      const base = serve(async (request) => {
        requests += 1;
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/api/cli/token/refresh");
        expect(await request.json()).toEqual({
          refresh_token: "recommend-refresh-old",
          client_id: "jfp-cli",
        });
        if (replacedDuringRefresh) await saveCredentials(replacement, f.env);
        return Response.json(rotated);
      });
      f.env.JFP_PREMIUM_API_URL = base + "/api";
      await saveCredentials({
        ...f.credentials,
        refresh_token: "recommend-refresh-old",
        expires_at: "2000-01-01T00:00:00Z",
      }, f.env);
      snapshot(f, [interest("reader-save", ["review"], "testing", ["saved"])]);
      const { status, payload } = await runCli(f.env);
      expect(requests).toBe(1);
      if (replacedDuringRefresh) {
        expect(status).toBe(1);
        expect(payload.code).toBe("session_changed");
        expect(payload).not.toHaveProperty("recommendations");
        expect(await loadCredentials(f.env)).toEqual(replacement);
      } else {
        expect(status).toBe(0);
        expect(payload.mode).toBe("for_you");
        expect(ids(payload)).toEqual(["review-match"]);
        expect(await loadCredentials(f.env)).toEqual(rotated);
      }
    });
  }
});

import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { getPrompt } from "@jeffreysprompts/core/prompts";

const packId = "release-pack";
const promptId = "release-pack-template";
const date = "2026-11-30T12:00:00.000Z";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "jfp-packs-http-"));
  const config = join(directory, ".config", "jfp");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeFileSync(join(config, "registry.json"), JSON.stringify({
    prompts: [getPrompt("idea-wizard")!], version: "pack-fixture", bundles: [], workflows: [],
  }));
  const state = {
    installed: false,
    requests: [] as { path: string; method: string }[],
    detailStatus: 200,
    detailOverride: undefined as unknown,
    installOverride: undefined as unknown,
    pack: {
      id: packId, title: "Release Pack", version: "1.0.0", promptCount: 1,
      isInstalled: true, installedAt: date, publishedAt: date,
      prompts: [{
        id: promptId, title: "Release Review", content: "Version one for {{AUDIENCE}}.", version: 1,
        metadata: {
          variables: [{ name: "AUDIENCE", label: "Audience", type: "select", required: true, options: ["engineering", "product"] }],
          tips: ["Verify the release notes."], tags: ["release"],
        },
      }],
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const url = new URL(request.url);
      state.requests.push({ path: url.pathname, method: request.method });
      if (request.headers.get("authorization") !== "Bearer pack-integration-token") {
        return Response.json({ error: "Missing token" }, { status: 401 });
      }
      if (url.pathname === `/api/cli/premium-packs/${packId}/install` && request.method === "POST") {
        const alreadyInstalled = state.installed;
        state.installed = true;
        return Response.json({ ok: true, data: state.installOverride ?? {
          installed: true, alreadyInstalled, packId, installedAt: date,
        } });
      }
      if (url.pathname === `/api/cli/premium-packs/${packId}` && request.method === "GET") {
        if (state.detailStatus !== 200) {
          return Response.json({ error: "Pack service unavailable" }, { status: state.detailStatus });
        }
        return Response.json({ ok: true, data: { pack: state.detailOverride ?? state.pack } });
      }
      if (url.pathname === "/api/cli/premium-packs" && request.method === "GET") {
        return Response.json({ ok: true, data: { packs: [state.pack], installedOnly: true } });
      }
      return Response.json({ error: "Unexpected endpoint" }, { status: 404 });
    },
  });
  const env = {
    ...process.env, JFP_HOME: directory, XDG_CONFIG_HOME: join(directory, ".config"),
    JFP_TOKEN: "pack-integration-token", JFP_PREMIUM_API_URL: new URL("api", server.url).href,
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
    state, server, run,
    cache: join(config, "library", "packs", `${packId}.json`),
    manifest: join(config, "library", "packs", "manifest.json"),
  };
}

describe("premium pack refresh through the executable and canonical HTTP API", () => {
  it("refreshes an already installed healthy pack and renders its constrained templates offline", async () => {
    const test = fixture();
    try {
      const installed = await test.run("packs", "install", packId);
      expect(installed.exit).toBe(0);
      expect(installed.payload.cache).toMatchObject({ ok: true, version: "1.0.0" });
      test.state.pack.version = "2.0.0";
      test.state.pack.prompts[0].version = 2;
      test.state.pack.prompts[0].content = "Version two for {{AUDIENCE}} with the current release.";

      const updated = await test.run("packs", "update", packId);
      expect(updated.exit).toBe(0);
      expect(updated.payload).toMatchObject({
        installed: true, alreadyInstalled: true, action: "update",
        cache: { ok: true, version: "2.0.0", previousVersion: "1.0.0" },
      });
      expect(test.state.requests.filter((request) => request.path.endsWith(packId)).length).toBe(2);
      const manifest = JSON.parse(readFileSync(test.manifest, "utf8"));
      expect(manifest.entries[0]).toMatchObject({ version: "2.0.0", installed: true });
      expect(manifest.entries[0].history[0].version).toBe("1.0.0");
      expect(JSON.parse(readFileSync(test.cache, "utf8")).prompts[0].content).toContain("Version two");

      test.server.stop(true);
      const shown = await test.run("show", promptId);
      expect(shown.exit).toBe(0);
      expect(shown.payload.version).toBe("2");
      expect(shown.payload.variables[0]).toMatchObject({ name: "AUDIENCE", type: "select", required: true });
      expect(shown.payload.tips).toEqual(["Verify the release notes."]);
      const rendered = await test.run("render", promptId, "--AUDIENCE=engineering");
      expect(rendered.exit).toBe(0);
      expect(rendered.payload.rendered).toBe("Version two for engineering with the current release.");
      const invalid = await test.run("render", promptId, "--AUDIENCE=everyone");
      expect(invalid.exit).toBe(2);
      expect(invalid.payload.error).toBe("invalid_variables");
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it.each(["network", "incomplete", "wrong-pack", "missing-content", "duplicate", "invalid-template", "invalid-version"])(
    "preserves the working cache and fails explicitly when an update is %s",
    async (failure) => {
      const test = fixture();
      try {
        expect((await test.run("packs", "install", packId)).exit).toBe(0);
        const cached = readFileSync(test.cache, "utf8");
        const manifest = readFileSync(test.manifest, "utf8");
        if (failure === "network") test.state.detailStatus = 503;
        if (failure === "incomplete") test.state.detailOverride = { ...test.state.pack, promptCount: 2 };
        if (failure === "wrong-pack") test.state.detailOverride = { ...test.state.pack, id: "another-pack" };
        if (failure === "invalid-version") test.state.detailOverride = { ...test.state.pack, version: 2 };
        if (failure === "missing-content") test.state.detailOverride = {
          ...test.state.pack, prompts: [{ ...test.state.pack.prompts[0], content: null }],
        };
        if (failure === "duplicate") test.state.detailOverride = {
          ...test.state.pack, promptCount: 2, prompts: [test.state.pack.prompts[0], test.state.pack.prompts[0]],
        };
        if (failure === "invalid-template") test.state.detailOverride = {
          ...test.state.pack, prompts: [{ ...test.state.pack.prompts[0], metadata: { variables: [{ name: "AUDIENCE", type: "unsupported" }] } }],
        };
        const updated = await test.run("packs", "update", packId);
        expect(updated.exit).toBe(1);
        expect(updated.payload).toMatchObject({ error: true, code: "cache_update_failed", cache: { ok: false } });
        expect(readFileSync(test.cache, "utf8")).toBe(cached);
        expect(readFileSync(test.manifest, "utf8")).toBe(manifest);
      } finally {
        test.server.stop(true);
      }
    }, 30000
  );

  it("reports a corrupted installed cache as needing an update and repairs it", async () => {
    const test = fixture();
    try {
      expect((await test.run("packs", "install", packId)).exit).toBe(0);
      writeFileSync(test.cache, "corrupted cache");
      const listed = await test.run("packs", "--installed");
      expect(listed.exit).toBe(0);
      expect(listed.payload.updatesAvailable).toBe(1);
      expect((await test.run("packs", "update", packId)).payload.cache.ok).toBe(true);
      expect(JSON.parse(readFileSync(test.cache, "utf8")).prompts[0].id).toBe(promptId);
      expect((await test.run("packs", "--installed")).payload.updatesAvailable).toBe(0);
    } finally {
      test.server.stop(true);
    }
  }, 30000);

  it("rejects mismatched install receipts without changing cached content", async () => {
    const test = fixture();
    try {
      expect((await test.run("packs", "install", packId)).exit).toBe(0);
      const cached = readFileSync(test.cache, "utf8");
      test.state.installOverride = { installed: true, packId: "wrong-pack" };
      const result = await test.run("packs", "update", packId);
      expect(result.exit).toBe(1);
      expect(result.payload.message).toContain("receipt");
      expect(readFileSync(test.cache, "utf8")).toBe(cached);
      expect(test.state.requests.filter((request) => request.path.endsWith(packId)).length).toBe(1);
    } finally {
      test.server.stop(true);
    }
  }, 30000);
});

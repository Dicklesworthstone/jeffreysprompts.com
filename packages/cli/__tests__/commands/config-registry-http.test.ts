import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prompts } from "@jeffreysprompts/core/prompts";

const PROJECT_ROOT = resolve(import.meta.dir, "../../../..");
const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "jfp-config-registry-http-"));
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      return Response.json({
        schemaVersion: 1,
        version: "1.0.0",
        prompts: [{ ...prompts[0], title: pathname }],
        bundles: [],
        workflows: [],
      });
    },
  });
  servers.push(server);
  const env: NodeJS.ProcessEnv = { ...process.env, JFP_HOME: directory, NO_COLOR: "1" };
  delete env.XDG_CONFIG_HOME;
  delete env.JFP_REGISTRY_URL;
  delete env.JFP_TOKEN;
  const configDir = join(directory, ".config", "jfp");
  return { env, configDir, origin: "http://127.0.0.1:" + server.port, requests };
}

async function runCli(env: NodeJS.ProcessEnv, args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, "run", join(PROJECT_ROOT, "jfp.ts"), ...args, "--json"],
    cwd: PROJECT_ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let expired = false;
  const watchdog = setTimeout(() => {
    expired = true;
    child.kill();
  }, 10_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (expired || exitCode !== 0) {
      throw new Error("CLI failed: " + args.join(" ") + "\n" + stdout + "\n" + stderr);
    }
    return JSON.parse(stdout) as Record<string, unknown>;
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill();
  }
}

describe("configured registry endpoints over HTTP", () => {
  for (const [key, alias] of [["url", "remote"], ["remote", "url"]]) {
    it("fetches the registry selected by config set registry." + key, async () => {
      const { env, configDir, origin, requests } = fixture();
      const endpoint = origin + "/configured-" + key;

      expect(await runCli(env, ["config", "set", "registry." + key, endpoint]))
        .toMatchObject({ success: true, value: endpoint });
      expect(await runCli(env, ["config", "get", "registry." + alias]))
        .toMatchObject({ value: endpoint });
      expect(await runCli(env, ["refresh"]))
        .toMatchObject({ success: true, source: "remote", promptCount: 1 });

      expect(requests).toEqual(["/configured-" + key]);
      expect(JSON.parse(readFileSync(join(configDir, "registry.json"), "utf8")).prompts[0].title)
        .toBe("/configured-" + key);
      expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")).registry)
        .toMatchObject({ url: endpoint, remote: endpoint });
    }, 20_000);
  }

  it("fetches a legacy stored registry.url without a remote field", async () => {
    const { env, configDir, origin, requests } = fixture();
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify({
      registry: { url: origin + "/legacy-url" },
    }));

    expect(await runCli(env, ["refresh"]))
      .toMatchObject({ success: true, source: "remote", promptCount: 1 });
    expect(requests).toEqual(["/legacy-url"]);
  }, 20_000);

  it("honors an environment override without persisting it during config set", async () => {
    const { env, configDir, origin, requests } = fixture();
    const endpoint = origin + "/stored";
    const overrideEnv = { ...env, JFP_REGISTRY_URL: origin + "/environment" };

    await runCli(overrideEnv, ["config", "set", "registry.url", endpoint]);
    expect(await runCli(overrideEnv, ["refresh"]))
      .toMatchObject({ success: true, source: "remote" });
    expect(await runCli(env, ["refresh"]))
      .toMatchObject({ success: true, source: "remote" });

    expect(requests).toEqual(["/environment", "/stored"]);
    expect(JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")).registry)
      .toMatchObject({ url: endpoint, remote: endpoint });
  }, 20_000);
});

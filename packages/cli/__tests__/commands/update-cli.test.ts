/**
 * Exercise release checks and installation using local binary fixtures.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { join } from "path";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { createHash } from "node:crypto";
import { tmpdir } from "os";

let testDir: string;
let originalJfpHome: string | undefined;

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalError = console.error;
const originalExit = process.exit;
let originalFetch: typeof fetch | undefined;

let updateCliCommand: typeof import("../../src/commands/update-cli").updateCliCommand;
let cliVersion: string;

beforeAll(async () => {
  testDir = mkdtempSync(join(tmpdir(), "jfp-update-test-"));
  originalJfpHome = process.env.JFP_HOME;
  process.env.JFP_HOME = testDir;

  const mod = await import("../../src/commands/update-cli");
  updateCliCommand = mod.updateCliCommand;

  const pkg = await import("../../package.json");
  cliVersion = pkg.version;
});

afterAll(() => {
  if (originalJfpHome === undefined) {
    delete process.env.JFP_HOME;
  } else {
    process.env.JFP_HOME = originalJfpHome;
  }
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;
  originalFetch = globalThis.fetch;

  console.log = (...args: unknown[]) => {
    output.push(args.join(" "));
  };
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
  console.error = originalError;
  process.exit = originalExit;
  if (originalFetch) globalThis.fetch = originalFetch;
});

describe("updateCliCommand", () => {
  it("reports no update when current version matches (JSON)", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ tag_name: `v${cliVersion}`, assets: [] }),
        { status: 200 }
      )) as typeof fetch;

    await updateCliCommand({ check: true, json: true });
    expect(exitCode).toBeUndefined();
    const json = JSON.parse(output.join(""));
    expect(json.hasUpdate).toBe(false);
    expect(json.currentVersion).toBe(cliVersion);
  });

  it("detects newer version (JSON)", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          tag_name: "v99.99.99",
          assets: [
            { name: "jfp-linux-x64", browser_download_url: "https://example.com/jfp" },
            { name: "jfp-linux-x64.sha256", browser_download_url: "https://example.com/jfp.sha256" },
          ],
        }),
        { status: 200 }
      )) as typeof fetch;

    await updateCliCommand({ check: true, json: true });
    expect(exitCode).toBeUndefined();
    const json = JSON.parse(output.join(""));
    expect(json.hasUpdate).toBe(true);
    expect(json.latestVersion).toBe("99.99.99");
  });

  it("handles network error gracefully (JSON)", async () => {
    globalThis.fetch = (async () => {
      throw new Error("Network error");
    }) as typeof fetch;

    try {
      await updateCliCommand({ check: true, json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit(1)") throw e;
    }
    expect(exitCode).toBe(1);
    const allOutput = output.join("");
    const json = JSON.parse(allOutput);
    expect(json.error).toBeDefined();
  });
});

// Shell fixtures can run directly on the Unix platforms we publish for.
describe.skipIf(process.platform === "win32")("install a compiled CLI update", () => {
  it.each(["valid", "wrong-version", "truncated", "oversize", "bad-hash", "broken-stream"])(
    "%s release", async (scenario) => {
      const root = mkdtempSync(join(testDir, "compiled-"));
      const installed = join(root, "jfp");
      const original = "#!/bin/sh\necho jfp/1.0.0\n";
      const advertised = "99.99.99";
      const actual = scenario === "wrong-version" ? "0.0.1" : advertised;
      const binary = `#!/bin/sh\n[ "$1" = --version ] && echo jfp/${actual}\n`;
      writeFileSync(installed, original, { mode: 0o755 });
      const descriptor = Object.getOwnPropertyDescriptor(process, "execPath")!;
      Object.defineProperty(process, "execPath", { ...descriptor, value: installed });
      const name = `jfp-${process.platform}-${process.arch}`;
      const hash = createHash("sha256").update(binary).digest("hex");
      globalThis.fetch = (async (input: string | URL | Request) => {
        switch (String(input)) {
          case "https://fixture.test/checksum":
            return new Response(scenario === "bad-hash" ? "0".repeat(64) : hash);
          case "https://fixture.test/binary": {
            if (scenario === "truncated") return new Response(binary.slice(0, -1));
            if (scenario === "oversize") return new Response(binary + "!");
            if (scenario === "broken-stream") {
              return new Response(new ReadableStream({
                pull(controller) { controller.error(new Error("Connection lost")); },
              }));
            }
            return new Response(binary);
          }
          default:
            return Response.json({ tag_name: `v${advertised}`, assets: [
              { name, browser_download_url: "https://fixture.test/binary", size: Buffer.byteLength(binary) },
              { name: name + ".sha256", browser_download_url: "https://fixture.test/checksum" },
            ] });
        }
      }) as typeof fetch;
      try {
        if (scenario === "valid") {
          await updateCliCommand({ json: true });
          expect(readFileSync(installed, "utf8")).toBe(binary);
          expect(readFileSync(installed + ".bak", "utf8")).toBe(original);
          expect(JSON.parse(output.join("")).message).toContain(advertised);
        } else {
          await expect(updateCliCommand({ json: true })).rejects.toThrow("process.exit(1)");
          expect(readFileSync(installed, "utf8")).toBe(original);
          expect(readdirSync(root)).toEqual(["jfp"]);
          expect(JSON.parse(output.join("")).error).toBeTruthy();
        }
      } finally {
        Object.defineProperty(process, "execPath", descriptor);
      }
    },
  );
});

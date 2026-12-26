
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll } from "bun:test";
import { join } from "path";
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";

// Test helpers
let testDir: string;
let originalJfpHome: string | undefined;
let originalXdgConfigHome: string | undefined;
let originalRegistryUrl: string | undefined;

let output: string[] = [];
let errors: string[] = [];
let exitCode: number | undefined;

const originalLog = console.log;
const originalError = console.error;
const originalExit = process.exit;

// Create temp directory and set JFP_HOME before importing commands
beforeAll(() => {
  testDir = mkdtempSync(join(tmpdir(), "jfp-config-test-"));
  originalJfpHome = process.env.JFP_HOME;
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  originalRegistryUrl = process.env.JFP_REGISTRY_URL;
  process.env.JFP_HOME = testDir;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.JFP_REGISTRY_URL;
});

afterAll(() => {
  // Restore env
  if (originalJfpHome === undefined) {
    delete process.env.JFP_HOME;
  } else {
    process.env.JFP_HOME = originalJfpHome;
  }
  if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  if (originalRegistryUrl === undefined) delete process.env.JFP_REGISTRY_URL;
  else process.env.JFP_REGISTRY_URL = originalRegistryUrl;

  // Cleanup temp directory
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch (e) {
    console.error("Failed to cleanup test dir:", e);
  }
});

// Dynamically import commands after setting JFP_HOME
const { configSetCommand, configGetCommand, configListCommand, configResetCommand } = await import("../../src/commands/config");
const { loadConfig } = await import("../../src/lib/config");

beforeEach(() => {
  output = [];
  errors = [];
  exitCode = undefined;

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
});

describe("config commands", () => {
  for (const malformed of ["{partial", '{"futureOption":true}', '{"registry":{"url":"bad"}}']) {
    it("preserves unrecognized or malformed configuration on set: " + malformed, async () => {
      const configDir = join(testDir, ".config", "jfp");
      const path = join(configDir, "config.json");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(path, malformed);
      await expect(configSetCommand("output.json", "true", { json: true })).rejects.toThrow("process.exit(1)");
      expect(JSON.parse(output.join("")).code).toBe("config_write_failed");
      expect(readFileSync(path, "utf8")).toBe(malformed);

      await configResetCommand({ json: true });
      expect(JSON.parse(readFileSync(path, "utf8")).output.json).toBe(false);
    });
  }

  it("sets a boolean value", async () => {
    await configSetCommand("updates.autoCheck", "false", { json: true });
    
    expect(exitCode).toBeUndefined();
    const result = JSON.parse(output.join(""));
    expect(result.success).toBe(true);
    expect(result.value).toBe(false);

    const config = loadConfig();
    expect(config.updates.autoCheck).toBe(false);
  });

  it("sets a number value", async () => {
    await configSetCommand("registry.timeoutMs", "5000", { json: true });

    expect(exitCode).toBeUndefined();
    const result = JSON.parse(output.join(""));
    expect(result.success).toBe(true);
    expect(result.value).toBe(5000);

    const config = loadConfig();
    expect(config.registry.timeoutMs).toBe(5000);
  });

  it("sets a string value", async () => {
    await configSetCommand("registry.remote", "https://example.com", { json: true });

    expect(exitCode).toBeUndefined();
    const result = JSON.parse(output.join(""));
    expect(result.success).toBe(true);
    expect(result.value).toBe("https://example.com");

    const config = loadConfig();
    expect(config.registry.remote).toBe("https://example.com");
  });

  it("gets a value", async () => {
    await configSetCommand("registry.timeoutMs", "1234", { json: true });
    output = [];
    
    await configGetCommand("registry.timeoutMs", { json: true });
    
    const result = JSON.parse(output.join(""));
    expect(result.value).toBe(1234);
  });

  for (const key of ["registry.url", "registry.remote"]) {
    it("keeps both registry endpoint names in sync when setting " + key, async () => {
      const customUrl = "https://registry.example.com/prompts";
      await configSetCommand(key, customUrl, { json: true });

      expect(loadConfig().registry).toMatchObject({ url: customUrl, remote: customUrl });
      const stored = JSON.parse(readFileSync(join(testDir, ".config", "jfp", "config.json"), "utf8"));
      expect(stored.registry).toMatchObject({ url: customUrl, remote: customUrl });

      // Returning to the default must not resurrect the other name's old URL.
      const defaultUrl = "https://jeffreysprompts.com/api/prompts";
      await configSetCommand(key, defaultUrl, { json: true });
      expect(loadConfig().registry).toMatchObject({ url: defaultUrl, remote: defaultUrl });
    });
  }

  it("fails on unknown key", async () => {
    try {
      await configSetCommand("invalid.key", "foo", { json: true });
    } catch (e) {
      if ((e as Error).message !== "process.exit(1)") throw e;
    }
    
    expect(exitCode).toBe(1);
    const result = JSON.parse(output.join(""));
    expect(result.error).toBe(true);
    expect(result.code).toBe("invalid_key");
  });

  it("resets config", async () => {
    await configSetCommand("registry.timeoutMs", "9999", { json: true });
    output = [];
    
    await configResetCommand({ json: true });
    
    expect(exitCode).toBeUndefined();
    const result = JSON.parse(output.join(""));
    expect(result.reset).toBe(true);
    
    const config = loadConfig();
    expect(config.registry.timeoutMs).toBe(2000); // Default value
  });
  
  it("ambiguous type handling", async () => {
    // skills.projectDir is a string. If we set it to "true", it should remain a string.
    await configSetCommand("skills.projectDir", "true", { json: true });
    
    const result = JSON.parse(output.join(""));
    // Fixed behavior: preserves string type
    expect(result.value).toBe("true"); 
    
    const config = loadConfig();
    expect(config.skills.projectDir).toBe("true"); 
  });
});

describe("output settings in a terminal", () => {
  const home = mkdtempSync(join(tmpdir(), "jfp-output-settings-"));

  async function runInTerminal(args: string[], env: Record<string, string> = {}): Promise<string> {
    const decoder = new TextDecoder();
    let text = "";
    const inherited = { ...process.env };
    for (const name of ["NO_COLOR", "JFP_NO_COLOR", "FORCE_COLOR"]) delete inherited[name];
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../../../jfp.ts"), ...args], {
      env: { ...inherited, HOME: home, JFP_HOME: home, JFP_NO_UPDATE_CHECK: "1", TERM: "xterm-256color", ...env },
      terminal: { cols: 100, rows: 40, data: (_terminal, chunk) => { text += decoder.decode(chunk, { stream: true }); } },
    });
    expect(await child.exited).toBe(0);
    return text;
  }

  it("obeys NO_COLOR, output.color and output.json", async () => {
    const color = "\u001b[";
    expect(await runInTerminal(["bundles"])).toContain(color);
    expect(await runInTerminal(["bundles"], { NO_COLOR: "1" })).not.toContain(color);
    expect(await runInTerminal(["bundles"], { JFP_NO_COLOR: "1" })).not.toContain(color);

    await runInTerminal(["config", "set", "output.color", "false"]);
    const plain = await runInTerminal(["bundles"]);
    expect(plain).not.toContain(color);
    expect(plain.trimStart()).not.toStartWith("[");

    await runInTerminal(["config", "set", "output.json", "true"]);
    expect(Array.isArray(JSON.parse(await runInTerminal(["bundles"])))).toBe(true);
    expect((await runInTerminal(["show", "idea-wizard", "--raw"])).trimStart()).not.toStartWith("{");
  }, 30_000);
});

// @vitest-environment node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GET } from "./route";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function install(scenario: string) {
  const root = mkdtempSync(join(tmpdir(), "jfp installer "));
  roots.push(root);
  const bin = join(root, "bin");
  const target = join(root, "installed tools");
  mkdirSync(bin);
  mkdirSync(target);
  const previous = "#!/bin/sh\necho previous\n";
  const candidate = scenario === "incompatible"
    ? "#!/bin/sh\nexit 126\n"
    : "#!/bin/sh\n[ \"$1\" = --version ] && echo jfp/1.0.4\n";
  const installed = join(target, "jfp");
  writeFileSync(installed, previous, { mode: 0o755 });
  writeFileSync(join(root, "release"), candidate);
  writeFileSync(join(root, "checksum"), createHash("sha256").update(candidate).digest("hex") + "\n");
  function command(name: string, body: string) {
    writeFileSync(join(bin, name), "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o755 });
  }
  command("uname", 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac');
  command("curl", `
case "$2" in
  */jfp-linux-x64.sha256)
    case "$SCENARIO" in
      missing) exit 22;;
      empty) : > "$4";;
      mismatch) printf '%064d\\n' 0 > "$4";;
      *) cp "$FIXTURES/checksum" "$4";;
    esac;;
  */jfp-linux-x64)
    case "$SCENARIO" in source*) exit 22;; esac
    cp "$FIXTURES/release" "$4";;
  *) exit 2;;
esac`);
  command("git", 'case "$SCENARIO" in source*) mkdir "$5";; *) exit 50;; esac');
  command("bun", `
case "$1" in
  install) [ "$SCENARIO" != source-failed ];;
  build) cp "$FIXTURES/release" "$5";;
  *) exit 1;;
esac`);
  const response = await GET();
  const result = spawnSync("bash", [], {
    input: await response.text(),
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, PATH: bin + ":" + process.env.PATH, SCENARIO: scenario, FIXTURES: root, JFP_INSTALL_DIR: "installed tools" },
  });
  expect(result.error).toBeUndefined();
  expect(readdirSync(target)).toEqual(["jfp"]);
  return { result, contents: readFileSync(installed, "utf8"), previous, candidate };
}

describe("public CLI installer", () => {
  it.each(["release", "source"])("installs a working %s build", async (scenario) => {
    const { result, contents, candidate } = await install(scenario);
    expect(result.status, result.stderr).toBe(0);
    expect(contents).toBe(candidate);
  });

  it.each(["missing", "empty", "mismatch", "incompatible", "source-failed"])(
    "preserves the installed CLI on %s failure", async (scenario) => {
      const { result, contents, previous } = await install(scenario);
      expect(result.status).not.toBe(0);
      expect(contents).toBe(previous);
      expect(result.stdout).not.toContain("installed successfully");
    },
  );
});

import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";

// Exercise the real argument parser, registry composition, command, and filesystem.
describe("workflow CLI", () => {
  let testDir: string;
  let configDir: string;
  let env: NodeJS.ProcessEnv;
  let prompts: Prompt[];
  let workflow: Workflow;

  function writeRegistry(workflows: unknown[] = [workflow]) {
    writeFileSync(join(configDir, "registry.json"), JSON.stringify({
      version: "workflow-test", prompts, bundles: [], workflows,
    }));
  }

  async function run(...args: string[]) {
    const child = Bun.spawn([process.execPath, new URL("../../../../jfp.ts", import.meta.url).pathname, ...args], {
      cwd: testDir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "jfp-workflows-"));
    configDir = join(testDir, "config", "jfp");
    mkdirSync(configDir, { recursive: true });
    env = {
      ...process.env, JFP_HOME: testDir, XDG_CONFIG_HOME: join(testDir, "config"),
      XDG_DATA_HOME: join(testDir, "data"), JFP_TOKEN: "", NO_COLOR: "1",
    };
    writeFileSync(join(configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false, remote: "http://127.0.0.1:1/registry", timeoutMs: 100 },
      updates: { autoCheck: false },
    }));
    prompts = [{
      id: "idea-wizard", title: "Current ideation", description: "Current catalog version",
      category: "ideation", tags: ["workflow"], author: "Test", version: "2.0.0", created: "2026-01-01",
      content: "CURRENT CATALOG IDEAS",
    }, {
      id: "custom-review", title: "Custom review", description: "Newly published template",
      category: "testing", tags: ["workflow"], author: "Test", version: "1.0.0", created: "2026-01-01",
      content: "Review {{TARGET}} with these checks: ```checks```",
      variables: [{ name: "TARGET", type: "text", label: "Target", required: true }],
    }];
    workflow = {
      id: "release-review", title: "Release review", description: "Iterate after a review",
      whenToUse: ["Before publishing a release"],
      steps: [
        { id: "draft", promptId: "idea-wizard", note: "Draft the change" },
        { id: "review", promptId: "custom-review", note: "Review the draft from step 1" },
        { id: "revise", promptId: "idea-wizard", note: "Apply review feedback from step 2" },
      ],
    };
    writeRegistry();
  });

  it("opens browser workflow files, resolves local prompts and restores the publisher on removal", async () => {
    const dir = join(configDir, "local");
    mkdirSync(dir);
    const filename = join(dir, "review.workflow.json");
    const draft = {
      ...workflow, title: "My release checks",
      steps: [
        { id: "first", promptId: "my-check", note: "Check before changes" },
        { id: "again", promptId: "my-check", note: "Repeat after edits" },
      ],
    };
    writeFileSync(filename, JSON.stringify(draft));
    writeFileSync(join(dir, "my-check.md"), "Inspect the local release and identify outstanding changes.");
    const listed = await run("workflows", "--json");
    expect(JSON.parse(listed.stdout)).toEqual([expect.objectContaining({ title: draft.title, stepCount: 2, missing: [] })]);
    const exported = await run("export", "--workflow", workflow.id, "--stdout");
    expect(exported.code).toBe(0);
    expect(exported.stdout.match(/Inspect the local release/g)).toHaveLength(2);
    expect(exported.stdout).toContain("Repeat after edits");
    expect(JSON.parse(readFileSync(join(configDir, "registry.json"), "utf8")).workflows).toEqual([workflow]);
    unlinkSync(filename);
    expect(JSON.parse((await run("workflow", workflow.id)).stdout).title).toBe(workflow.title);
  });

  it("discovers current registry workflows in piped JSON", async () => {
    const result = await run("workflows");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{
      id: "release-review", title: "Release review", description: "Iterate after a review",
      stepCount: 3, whenToUse: ["Before publishing a release"], missing: [],
    }]);
  });

  it("shows full ordered prompts, variables, and repeated steps", async () => {
    const result = await run("workflow", "release-review", "--json");
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.steps.map((step: { id: string }) => step.id)).toEqual(["draft", "review", "revise"]);
    expect(output.steps.map((step: { prompt: Prompt }) => step.prompt.content)).toEqual([
      prompts[0].content, prompts[1].content, prompts[0].content,
    ]);
    expect(output.steps[1].prompt.variables).toEqual(prompts[1].variables);
    expect(output.steps[2].note).toBe("Apply review feedback from step 2");
  });

  it("exports current prompt bodies and handoff notes to a raw stdout pipe", async () => {
    const result = await run("export", "--workflow", "release-review", "--stdout");
    expect(result.code).toBe(0);
    expect(result.stdout).toStartWith("# Release review\n");
    expect(result.stdout).toContain("Before publishing a release");
    expect(result.stdout.match(/CURRENT CATALOG IDEAS/g)).toHaveLength(2);
    expect(result.stdout.indexOf("### Step 1: Current ideation")).toBeLessThan(result.stdout.indexOf("### Step 2: Custom review"));
    expect(result.stdout.indexOf("### Step 2: Custom review")).toBeLessThan(result.stdout.indexOf("### Step 3: Current ideation"));
    expect(result.stdout).toContain("**Handoff note:** Apply review feedback from step 2");
    expect(result.stdout).toContain("````\nReview {{TARGET}} with these checks: ```checks```\n````");
    expect(existsSync(join(testDir, "release-review.md"))).toBe(false);
  });

  it("exports complete workflow documents inside explicit JSON stdout", async () => {
    const result = await run("export", "--workflow", "release-review", "--stdout", "--json");
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ success: true, format: "md", stdout: true });
    expect(output.exported).toHaveLength(1);
    expect(output.exported[0].id).toBe("release-review");
    expect(output.exported[0].content).toContain("### Step 3: Current ideation");
  });

  it("exports portable workflow JSON even when a referenced prompt is unavailable", async () => {
    workflow.steps[1].promptId = "missing-on-this-device";
    writeRegistry();
    const result = await run("export", "--workflow", workflow.id, "--format", "json", "--stdout");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(workflow);
    const outDir = join(testDir, "portable");
    const written = await run("export", "--workflow", workflow.id, "--format", "json", "--output-dir", outDir);
    expect(written.code).toBe(0);
    expect(readFileSync(join(outDir, workflow.id + ".workflow.json"), "utf8")).toBe(result.stdout);
    const markdown = await run("export", "--workflow", workflow.id, "--stdout", "--json");
    expect(markdown.code).toBe(1);
    expect(JSON.parse(markdown.stdout).code).toBe("incomplete_workflow");
  });

  it("writes a single complete Markdown file through the existing atomic export path", async () => {
    const outputDir = join(testDir, "exports");
    const result = await run("export", "--workflow", "release-review", "--output-dir", outputDir);
    expect(result.code).toBe(0);
    const file = join(outputDir, "release-review.md");
    expect(JSON.parse(result.stdout).exported).toEqual([{ id: "release-review", file }]);
    expect(readFileSync(file, "utf8")).toContain("### Step 3: Current ideation");
    expect(readdirSync(outputDir)).toEqual(["release-review.md"]);
  });

  it("uses local overrides and the saved offline library in workflow steps", async () => {
    mkdirSync(join(configDir, "local"));
    writeFileSync(join(configDir, "local", "idea-wizard.md"), "---\ntitle: Local ideas\n---\nLOCAL OVERRIDE CONTENT FOR THIS WORKFLOW");
    mkdirSync(join(configDir, "library"));
    writeFileSync(join(configDir, "library", "prompts.json"), JSON.stringify([{
      id: "saved-review", title: "Saved review", content: "SAVED OFFLINE CONTENT",
      description: "Saved prompt", category: "testing", tags: ["saved"], saved_at: "2026-01-01T00:00:00.000Z",
    }]));
    workflow.steps[1].promptId = "saved-review";
    writeRegistry();
    const result = await run("export", "--workflow", "release-review", "--stdout");
    expect(result.code).toBe(0);
    expect(result.stdout.match(/LOCAL OVERRIDE/g)).toHaveLength(2);
    expect(result.stdout).toContain("SAVED OFFLINE CONTENT");
    expect(result.stdout).not.toContain("CURRENT CATALOG IDEAS");
  });

  it("reports unavailable members and never falls back to embedded prompt content or overwrites an export", async () => {
    workflow.steps[1].promptId = "readme-reviser";
    writeRegistry();
    const listing = await run("workflows", "--json");
    expect(JSON.parse(listing.stdout)[0].missing).toEqual(["readme-reviser"]);
    const file = join(testDir, "release-review.md");
    writeFileSync(file, "Previous valid export");
    for (const args of [["workflow", "release-review"], ["export", "--workflow", "release-review"]]) {
      const result = await run(...args);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ error: true, code: "incomplete_workflow", missing: ["readme-reviser"] });
    }
    expect(readFileSync(file, "utf8")).toBe("Previous valid export");
  });

  it("rejects empty and malformed workflow chains before creating output directories", async () => {
    for (const invalid of [
      { ...workflow, steps: [] },
      { ...workflow, steps: [{ id: "broken", promptId: "idea-wizard", note: 7 }] },
    ]) {
      writeRegistry([invalid]);
      const outputDir = join(testDir, "unwritten");
      const result = await run("export", "--workflow", "release-review", "--output-dir", outputDir);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).code).toBe("invalid_workflow");
      expect(existsSync(outputDir)).toBe(false);
    }
  });

  it("rejects unknown IDs and conflicting export selectors", async () => {
    const unknown = await run("workflow", "unknown");
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout).code).toBe("not_found");
    for (const selector of [["idea-wizard"], ["--all"], ["--bundle", "getting-started"]]) {
      const result = await run("export", "--workflow", "release-review", ...selector);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).code).toBe("invalid_selection");
    }
    expect(existsSync(join(testDir, "release-review.md"))).toBe(false);
  });

  it("keeps an explicitly empty cached workflow catalog empty", async () => {
    prompts = [];
    writeRegistry([]);
    expect(JSON.parse((await run("workflows")).stdout)).toEqual([]);
  });

  it("offers the bundled workflow when no usable cache or network is available", async () => {
    unlinkSync(join(configDir, "registry.json"));
    const result = await run("workflows");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).some((item: { id: string }) => item.id === "new-feature")).toBe(true);
    const exported = await run("export", "--workflow", "new-feature", "--stdout");
    expect(exported.code).toBe(0);
    expect(exported.stdout).toContain("### Step 1: The Idea Wizard");
    expect(exported.stdout).toContain("### Step 2: The README Reviser");
  });
});

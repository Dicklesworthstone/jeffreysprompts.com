import { describe, expect, it } from "vitest";
import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { MAX_WORKFLOW_VALUE_BYTES } from "@jeffreysprompts/core/template";
import { compileExport, validateWorkflowDraftSize } from "./export-request";

const prompt: Prompt = {
  ...getPrompt("idea-wizard")!,
  id: "prepared-review",
  title: "Prepared review",
  content: "Review {{PROJECT}} in {{STYLE}} mode. {{NOTES}}",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "STYLE", label: "Style", type: "select", default: "brief", options: ["brief", "full"] },
  ],
};
const workflow: Workflow = {
  id: "prepared-chain", title: "Prepared chain", description: "Review and verify.",
  whenToUse: ["Before a release"],
  steps: [
    { id: "first", promptId: prompt.id, note: "Collect evidence" },
    { id: "second", promptId: prompt.id, note: "Verify the changes" },
  ],
};
const catalog = new Map([[prompt.id, prompt]]);

describe("prepared workflow exports", () => {
  for (const format of ["md", "skill"] as const) {
    it("exports distinct repeated steps, literal values and context as " + format, async () => {
      const inputs = {
        variables: { PROJECT: "Alpha", NOTES: "Keep $& and {{PROJECT}} literal." },
        steps: { second: { variables: { PROJECT: "Beta", STYLE: "full" }, context: "Earlier {{PROJECT}} findings." } },
      };
      const before = JSON.stringify({ workflow, prompt, inputs });
      const output = await compileExport({ workflow, format, inputs }, catalog);
      const first = output.content.indexOf("Review Alpha in brief mode.");
      const second = output.content.indexOf("Review Beta in full mode.");
      expect(first).toBeGreaterThan(-1);
      expect(second).toBeGreaterThan(first);
      expect(output.content).toContain("Keep $& and {{PROJECT}} literal.");
      expect(output.content).toContain("**Context:**\nEarlier {{PROJECT}} findings.");
      expect(output.content).toContain("Collect evidence");
      expect(output.content).toContain("Verify the changes");
      expect(output.filename).toBe(format === "skill" ? "SKILL.md" : "prepared-chain.md");
      expect(JSON.stringify({ workflow, prompt, inputs })).toBe(before);
    });
  }

  it("keeps existing definition exports raw until inputs are explicitly requested", async () => {
    const output = await compileExport({ workflow, format: "md" }, catalog);
    expect(output.content.split(prompt.content)).toHaveLength(3);
    await expect(compileExport({ workflow, format: "md", inputs: {} }, catalog))
      .rejects.toMatchObject({
        code: "invalid_workflow_inputs", status: 400,
        details: { issues: [
          { stepId: "first", missing: ["PROJECT"] },
          { stepId: "second", missing: ["PROJECT"] },
        ] },
      });
  });

  it("reports all required and choice failures before returning a document", async () => {
    await expect(compileExport({
      workflow, format: "skill", inputs: { variables: { PROJECT: " ", STYLE: "invalid" } },
    }, catalog)).rejects.toMatchObject({
      code: "invalid_workflow_inputs", status: 400,
      details: { issues: [
        { stepId: "first", missing: ["PROJECT"], invalid: [{ name: "STYLE" }] },
        { stepId: "second", missing: ["PROJECT"], invalid: [{ name: "STYLE" }] },
      ] },
    });
  });

  it("clears optional defaults and preserves file values as literal contents", async () => {
    const filePrompt: Prompt = {
      ...prompt, content: "{{PROJECT}} {{STYLE}} {{FILE}}",
      variables: [...prompt.variables!, { name: "FILE", label: "File", type: "file", required: true }],
    };
    const output = await compileExport({
      workflow, format: "md",
      inputs: { variables: { PROJECT: "Alpha", STYLE: "", FILE: "/literal/file-contents.md" } },
    }, new Map([[prompt.id, filePrompt]]));
    expect(output.content).toContain("Alpha  /literal/file-contents.md");
    expect(output.content).not.toContain("Alpha brief");
  });

  it("rejects unknown steps and malformed dictionaries", async () => {
    await expect(compileExport({
      workflow, format: "md", inputs: { steps: { missing: { context: "Unknown step" } } },
    }, catalog)).rejects.toMatchObject({
      code: "invalid_workflow_inputs",
      details: { issues: [{ stepId: "missing", code: "unknown_step" }] },
    });
    for (const inputs of [null, [], { variables: { PROJECT: 7 } }, { steps: { first: { note: "Wrong field" } } }]) {
      await expect(compileExport({ workflow, format: "md", inputs }, catalog))
        .rejects.toMatchObject({ code: "invalid_inputs", status: 400 });
    }
  });

  it("uses the supplied snapshot and refuses to export withdrawn prompts", async () => {
    const published = getPrompt("idea-wizard")!;
    const definition = { ...workflow, steps: [{ id: "first", promptId: published.id, note: "" }] };
    await expect(compileExport({ workflow: definition, format: "md", inputs: {} }, new Map()))
      .rejects.toMatchObject({ code: "not_found", status: 404, details: { missing: [published.id] } });
  });

  it("retains literal dictionary names through the API validation boundary", async () => {
    const special: Prompt = { ...prompt, content: "{{constructor}} {{toString}} {{__proto__}}", variables: [] };
    const inputs = JSON.parse('{"variables":{"constructor":"factory","toString":"formatter","__proto__":"literal"}}');
    const output = await compileExport({ workflow, format: "md", inputs }, new Map([[prompt.id, special]]));
    expect(output.content.split("factory formatter literal")).toHaveLength(3);
  });

  it("enforces UTF-8 limits on both variable contents and per-step context", async () => {
    const oversized = "é".repeat(MAX_WORKFLOW_VALUE_BYTES / 2 + 1);
    for (const inputs of [
      { variables: { PROJECT: oversized } },
      { steps: { first: { context: oversized } } },
      { variables: { PROJECT: "a".repeat(140000), NOTES: "b".repeat(140000) } },
    ]) {
      await expect(compileExport({ workflow, format: "md", inputs }, catalog))
        .rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    }
  });

  it("includes the workflow definition and format in the full request budget", () => {
    const definition = {
      ...workflow,
      steps: Array.from({ length: 20 }, (_, index) => ({
        id: "step-" + index, promptId: prompt.id, note: "n".repeat(4000),
      })),
    };
    expect(() => validateWorkflowDraftSize(definition, { variables: { PROJECT: "p".repeat(190000) } }, "skill"))
      .toThrow("The workflow and its inputs must be smaller than 256 KB.");

    const inputs = { variables: { PROJECT: "p".repeat(200000), NOTES: "" } };
    const baseBytes = new TextEncoder().encode(JSON.stringify({ workflow, format: "md", inputs })).byteLength;
    inputs.variables.NOTES = "n".repeat(256 * 1024 - baseBytes);
    expect(() => validateWorkflowDraftSize(workflow, inputs, "md")).not.toThrow();
    expect(() => validateWorkflowDraftSize(workflow, inputs, "skill"))
      .toThrow("The workflow and its inputs must be smaller than 256 KB.");
  });
});

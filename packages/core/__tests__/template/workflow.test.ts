import { describe, expect, it } from "bun:test";
import type { Prompt } from "../../src/prompts/types";
import type { Workflow } from "../../src/prompts/workflows";
import { generateWorkflowMarkdown } from "../../src/export/markdown";
import { generateWorkflowSkillMd } from "../../src/export/skill-document";
import {
  compileWorkflow, parseWorkflowInputs, WorkflowInputError,
  MAX_WORKFLOW_VALUE_BYTES,
} from "../../src/template/workflow";

const prompt: Prompt = {
  id: "project-review", title: "Project review", description: "Review a project thoroughly.",
  category: "testing", tags: ["review"], author: "Test", version: "1.0.0", created: "2026-01-01",
  content: "Review {{PROJECT}} in {{STYLE}} mode.\n{{NOTES}}",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true, default: "Authored project" },
    { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
  ],
};
const workflow: Workflow = {
  id: "two-reviews", title: "Two project reviews", description: "Review, then verify.",
  whenToUse: ["Before release"],
  steps: [
    { id: "first", promptId: prompt.id, note: "Record the first findings." },
    { id: "second", promptId: prompt.id, note: "Verify the changes." },
  ],
};

describe("workflow input compilation", () => {
  it("resolves authored defaults, shared values and distinct repeated-step overrides in order", () => {
    const result = compileWorkflow(workflow, () => prompt, {
      variables: { PROJECT: "Shared project", NOTES: "Keep $& and {{PROJECT}} literally." },
      steps: { second: { variables: { PROJECT: "Second project", STYLE: "full" }, context: "Literal {{PROJECT}} context." } },
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.steps.map((step) => step.id)).toEqual(["first", "second"]);
    expect(result.steps[0].prompt.content).toBe("Review Shared project in brief mode.\nKeep $& and {{PROJECT}} literally.");
    expect(result.steps[1].prompt.content).toBe("Review Second project in full mode.\nKeep $& and {{PROJECT}} literally.\n\n---\n\n**Context:**\nLiteral {{PROJECT}} context.");
    expect(result.steps[1].note).toBe("Verify the changes.");
  });

  it("keeps source definitions, prompt metadata and caller input unchanged", () => {
    const inputs = { variables: { PROJECT: "My project", NOTES: "" } };
    const before = JSON.stringify({ workflow, prompt, inputs });
    const result = compileWorkflow(workflow, () => prompt, inputs);
    expect(result.ok).toBe(true);
    expect(JSON.stringify({ workflow, prompt, inputs })).toBe(before);
    expect(result.steps[0].prompt).not.toBe(prompt);
    expect(result.steps[0].prompt.variables?.[0].default).toBe("Authored project");
  });

  it("clears optional authored defaults when a step explicitly supplies blank text", () => {
    const result = compileWorkflow(workflow, () => prompt, {
      variables: { NOTES: "" },
      steps: { second: { variables: { STYLE: "" } } },
    });
    expect(result.ok).toBe(true);
    expect(result.steps[0].prompt.content).toBe("Review Authored project in brief mode.\n");
    expect(result.steps[1].prompt.content).toBe("Review Authored project in  mode.\n");
  });

  it("validates explicit blank required fields instead of restoring their defaults", () => {
    const result = compileWorkflow(workflow, () => prompt, {
      steps: { second: { variables: { PROJECT: " " } } },
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0].stepId).toBe("second");
    expect(result.issues[0].missing).toEqual(["PROJECT"]);
    expect(result.steps).toHaveLength(1);
  });

  it("reports invalid choices for every affected step", () => {
    const result = compileWorkflow(workflow, () => prompt, { variables: { STYLE: "unsupported" } });
    expect(result.ok).toBe(false);
    expect(result.steps).toHaveLength(0);
    expect(result.issues.map((issue) => issue.stepId)).toEqual(["first", "second"]);
    expect(result.issues[0].invalid?.[0].name).toBe("STYLE");
  });

  it("uses literal file values without reading paths and appends context only to its own step", () => {
    const filePrompt: Prompt = {
      ...prompt, content: "{{FILE}}", variables: [{ name: "FILE", label: "File", type: "file", required: true }],
    };
    const result = compileWorkflow(workflow, () => filePrompt, {
      variables: { FILE: "/this/is/literal/text.md" },
      steps: { first: { context: "First step notes" } },
    });
    expect(result.ok).toBe(true);
    expect(result.steps[0].prompt.content).toBe("/this/is/literal/text.md\n\n---\n\n**Context:**\nFirst step notes");
    expect(result.steps[1].prompt.content).toBe("/this/is/literal/text.md");
  });

  it("does not resolve unfilled optional placeholders through object prototypes", () => {
    const unusual: Prompt = { ...prompt, variables: [], content: "{{constructor}} {{toString}} {{__proto__}}" };
    const blank = compileWorkflow(workflow, () => unusual);
    expect(blank.ok).toBe(true);
    expect(blank.steps[0].prompt.content).toBe(unusual.content);

    const values = JSON.parse('{"constructor":"factory","toString":"formatter","__proto__":"literal"}');
    const filled = compileWorkflow(workflow, () => unusual, { variables: values });
    expect(filled.steps[0].prompt.content).toBe("factory formatter literal");
    expect(Object.getPrototypeOf(filled.steps[0].variables)).toBe(null);
  });

  it("keeps prototype-shaped step IDs as ordinary own properties", () => {
    const definition = { ...workflow, steps: [{ id: "__proto__", promptId: prompt.id, note: "" }] };
    const inputs = JSON.parse('{"steps":{"__proto__":{"variables":{"PROJECT":"Own project"}}}}');
    const result = compileWorkflow(definition, () => prompt, inputs);
    expect(result.ok).toBe(true);
    expect(result.steps[0].prompt.content).toContain("Review Own project");
    expect(Object.getPrototypeOf(parseWorkflowInputs(inputs).steps)).toBe(null);
  });

  it("rejects unknown input steps before resolving any prompt", () => {
    let resolutions = 0;
    const result = compileWorkflow(workflow, () => { resolutions += 1; return prompt; }, {
      steps: { mistyped: { variables: { PROJECT: "Wrong step" } } },
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0].code).toBe("unknown_step");
    expect(result.issues[0].stepId).toBe("mistyped");
    expect(resolutions).toBe(0);
  });

  it("rejects duplicate and empty workflow step IDs before resolving prompts", () => {
    let resolutions = 0;
    for (const steps of [[], [workflow.steps[0], workflow.steps[0]], [{ ...workflow.steps[0], id: " " }]]) {
      const result = compileWorkflow({ ...workflow, steps }, () => { resolutions += 1; return prompt; });
      expect(result.ok).toBe(false);
      expect(result.issues[0].code).toBe("invalid_workflow");
    }
    expect(resolutions).toBe(0);
  });

  it("identifies unavailable prompts by stable step ID without substituting an embedded prompt", () => {
    const result = compileWorkflow(workflow, (_id, step) => step.id === "first" ? prompt : undefined);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([{
      stepId: "second", promptId: prompt.id, code: "missing_prompt",
      message: "Step second uses an unavailable prompt: " + prompt.id,
    }]);
  });

  it("rejects malformed dictionaries and unknown fields instead of silently ignoring them", () => {
    for (const invalid of [
      null, [], "text", { context: "unscoped" }, { variables: [] }, { variables: { PROJECT: 42 } },
      { variables: { "INVALID-NAME": "text" } }, { steps: [] }, { steps: { first: null } },
      { steps: { first: { context: 42 } } }, { steps: { first: { note: "unexpected" } } },
      { steps: { " ": {} } },
    ]) {
      expect(() => parseWorkflowInputs(invalid)).toThrow(WorkflowInputError);
    }
    expect(parseWorkflowInputs(undefined)).toEqual({});
    const result = compileWorkflow(workflow, () => prompt, { variables: { PROJECT: 42 } } as never);
    expect(result.ok).toBe(false);
    expect(result.issues[0].code).toBe("invalid_inputs");
  });

  it("enforces UTF-8 field limits and the combined input budget", () => {
    const allowed = "é".repeat(MAX_WORKFLOW_VALUE_BYTES / 2);
    expect(parseWorkflowInputs({ variables: { NOTES: allowed } }).variables?.NOTES).toBe(allowed);
    for (const input of [
      { variables: { NOTES: allowed + "é" } },
      { steps: { first: { context: allowed + "é" } } },
      { variables: { ONE: "a".repeat(140000), TWO: "b".repeat(140000) } },
    ]) {
      const result = compileWorkflow(workflow, () => prompt, input);
      expect(result.ok).toBe(false);
      expect(result.issues[0].code).toBe("inputs_too_large");
    }
  });

  it("measures normalized values even when an input object hides them with toJSON", () => {
    const inputs = Object.create({ toJSON: () => ({}) });
    inputs.variables = { ONE: "a".repeat(140000), TWO: "b".repeat(140000) };
    expect(() => parseWorkflowInputs(inputs)).toThrow(WorkflowInputError);
    const result = compileWorkflow(workflow, () => prompt, inputs);
    expect(result.ok).toBe(false);
    expect(result.issues[0].code).toBe("inputs_too_large");
  });

  it("renders Markdown and SKILL documents with the distinct compiled body for every occurrence", () => {
    const result = compileWorkflow(workflow, () => prompt, {
      variables: { NOTES: "" },
      steps: { first: { variables: { PROJECT: "Alpha" } }, second: { variables: { PROJECT: "Beta" } } },
    });
    expect(result.ok).toBe(true);
    const byStep = new Map(result.steps.map((step) => [step.id, step.prompt]));
    for (const generate of [generateWorkflowMarkdown, generateWorkflowSkillMd]) {
      const seen: number[] = [];
      const text = generate(workflow, (_id, step, index) => { seen.push(index); return byStep.get(step.id); });
      expect(seen).toEqual([0, 1]);
      expect(text).toContain("Review Alpha in brief mode.");
      expect(text).toContain("Review Beta in brief mode.");
      expect(text).toContain("Record the first findings.");
      expect(text.indexOf("Review Alpha")).toBeLessThan(text.indexOf("Review Beta"));
    }
  });
});

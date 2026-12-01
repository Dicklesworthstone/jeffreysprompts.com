import { describe, expect, it } from "bun:test";
import { generateWorkflowMarkdown } from "../../src/export/markdown";
import { generateWorkflowSkillMd } from "../../src/export/skill-document";
import type { Prompt } from "../../src/prompts/types";
import type { Workflow } from "../../src/prompts/workflows";

const prompt: Prompt = {
  id: "review-template", title: "Review template", description: "Review a project",
  category: "workflow", tags: [], author: "Test", version: "1.0.0", created: "2026-01-01",
  content: "Review {{TARGET}} using {{STYLE}}. {{FILE}}\n{{EXTRA}}\n```\nKeep this code intact.\n```",
  variables: [
    { name: "TARGET", label: "Target", description: "Project to review", type: "text", required: true },
    { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
    { name: "FILE", label: "Source file", type: "file" },
  ],
};
const plain: Prompt = { ...prompt, id: "plain", content: "Summarize the previous findings.", variables: undefined };
const workflow: Workflow = {
  id: "review-chain", title: "Review chain", description: "Review, revisit and summarize", whenToUse: [],
  steps: [
    { id: "review", promptId: prompt.id, note: "Collect findings" },
    { id: "revisit", promptId: prompt.id, note: "Revisit the findings" },
    { id: "summary", promptId: plain.id, note: "Preserve the conclusions" },
  ],
};

for (const [format, generate] of [
  ["Markdown", generateWorkflowMarkdown],
  ["SKILL.md", generateWorkflowSkillMd],
] as const) {
  describe(`${format} workflow input references`, () => {
    it("makes repeated steps independently addressable while preserving ordered prompt bodies", () => {
      const before = JSON.stringify({ workflow, prompt, plain });
      const document = generate(workflow, (id) => id === prompt.id ? prompt : plain);
      const sections = document.split("### Step ").slice(1);
      expect(sections).toHaveLength(3);
      for (const [index, step] of workflow.steps.entries()) {
        expect(sections[index]).toStartWith(`${index + 1}:`);
        expect(sections[index]).toContain("**Step ID:** `" + JSON.stringify(step.id) + "`");
        expect(sections[index]).toContain(step.note);
      }
      for (const [index, step] of workflow.steps.slice(0, 2).entries()) {
        const section = sections[index];
        expect(section).toContain("`steps[" + JSON.stringify(step.id) + "].variables`");
        expect(section).toContain('- `TARGET` (text, required): Target; Project to review');
        expect(section).toContain('- `STYLE` (select, optional): Style; default: `"brief"`; choices: `"brief"`, `"full"`');
        expect(section).toContain("- `FILE` (file, optional): Source file");
        expect(section).toContain("- `EXTRA` (text, optional): Extra");
        expect(section.indexOf("- `FILE`")).toBeLessThan(section.indexOf("- `EXTRA`"));
        expect(section).toContain('`""` clears optional defaults');
        expect(section).toContain("the CLI reads file paths; browser and MCP callers supply literal file contents");
        expect(section).toContain(prompt.content);
      }
      expect(sections[2]).toContain(plain.content);
      expect(sections[2]).not.toContain("**Inputs:**");
      expect(sections[2]).not.toContain("File inputs:");
      expect(JSON.stringify({ workflow, prompt, plain })).toBe(before);
    });

    it("preserves literal IDs, multiline defaults, empty defaults and select choices", () => {
      const id = 'review`phase\n"quoted"';
      const value = 'line one\n`code` | "quotes" \\folder';
      const unusual: Prompt = {
        ...prompt, content: "{{TEXT}} {{CHOICE}} {{ROOT}}",
        variables: [
          { name: "TEXT", label: "Text\n<source>", type: "multiline", default: value },
          { name: "CHOICE", label: "Choice", type: "select", options: ["", value], default: "" },
          { name: "ROOT", label: "Directory", type: "path" },
        ],
      };
      const document = generate({ ...workflow, steps: [{ id, promptId: prompt.id, note: "Keep exact values" }] }, () => unusual);
      expect(document).toContain("**Step ID:** ``" + JSON.stringify(id) + "``");
      expect(document).toContain("``steps[" + JSON.stringify(id) + "].variables``");
      expect(document).toContain("default: ``" + JSON.stringify(value) + "``");
      expect(document).toContain('default: `""`; choices: `""`, ``' + JSON.stringify(value) + "``");
      expect(document).toContain("- `TEXT` (multiline, optional): Text \\<source\\>");
      expect(document).toContain("- `ROOT` (path, optional): Directory");
      expect(document).not.toContain("File inputs:");
      expect(document).toContain(unusual.content);
    });

    it("keeps missing-prompt diagnostics tied to the stable step ID", () => {
      const document = generate({ ...workflow, steps: [workflow.steps[0]] }, () => undefined);
      expect(document).toContain('**Step ID:** `"review"`');
      expect(document).toContain("_Prompt not found in registry._");
      expect(document).not.toContain("**Inputs:**");
    });
  });
}

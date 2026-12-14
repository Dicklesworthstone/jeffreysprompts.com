import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import JSZip from "jszip";
import { getPrompt, promptsById } from "@jeffreysprompts/core/prompts/registry";
import { workflows, type Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { getUniqueDelimiter } from "@jeffreysprompts/core/export/skill-document";
import { compileExport, safeExportId, validatePromptDraftSize, MAX_PROMPT_TEXT_BYTES } from "./export-request";
import { exportPrompt, exportPromptCollection } from "./prompt-export";
import { downloadWorkflow } from "./workflow-export";

const template: Prompt = {
  ...getPrompt("idea-wizard")!,
  id: "offline-export-fixture",
  content: "Review {{APP}} for {{ENV}}. Keep {{OPTIONAL}} visible.",
  variables: [
    { name: "APP", label: "Application", type: "text", required: true },
    { name: "ENV", label: "Environment", type: "select", default: "staging", options: ["staging", "production"] },
  ],
};

const previousTemplate = promptsById.get(template.id);
const workflow: Workflow = {
  id: "offline-review",
  title: "Offline Review",
  description: "An ordered review with a repeated prompt.",
  steps: [
    { id: "first", promptId: "readme-reviser", note: "Review the current behavior." },
    { id: "second", promptId: "idea-wizard", note: "Use the review as context." },
    { id: "third", promptId: "readme-reviser", note: "Document the selected improvements." },
  ],
  whenToUse: ["Before a release"],
};

beforeEach(() => {
  promptsById.set(template.id, template);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network unavailable"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (previousTemplate) promptsById.set(template.id, previousTemplate);
  else promptsById.delete(template.id);
});

describe("offline prompt exports", () => {
  it.each(["md", "skill"] as const)("attributes a personal %s export to the authoring page without a fictitious catalog URL", async (format) => {
    const prompt = { ...template, id: "personal-draft", version: "2.4.1" };
    const exported = await compileExport({ promptId: prompt.id, format, variables: { APP: "Private project" } },
      new Map([[prompt.id, prompt]]), { sourceUrl: "https://jeffreysprompts.com/contribute" });
    expect(exported.content).toContain("https://jeffreysprompts.com/contribute");
    expect(exported.content).not.toContain("/prompts/personal-draft");
    expect(exported.content).toContain("Review Private project for staging.");
    expect(exported.filename).toBe(format === "md" ? "personal-draft.md" : "personal-draft.SKILL.md");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("keeps caller attribution out of the public request and disallows unsupported personal install scripts", async () => {
    await expect(compileExport({ promptId: template.id, format: "md", variables: { APP: "Demo" }, sourceUrl: "https://example.com" }))
      .rejects.toMatchObject({ code: "bad_request" });
    await expect(compileExport({ promptId: template.id, format: "install", variables: { APP: "Demo" } },
      new Map([[template.id, template]]), { sourceUrl: "https://jeffreysprompts.com/contribute" }))
      .rejects.toMatchObject({ code: "bad_request" });
  });

  it.each(["md", "skill", "install"] as const)("exports full registry content as %s with no network", async (format) => {
    const context = "Private project context: café 🚀";
    const output = await exportPrompt(getPrompt("idea-wizard")!, format, {}, context);
    expect(output).toContain(getPrompt("idea-wizard")!.content);
    expect(output).toContain(`**Context:**\n${context}`);
    expect(output).toContain("The Idea Wizard");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(["md", "skill", "install"] as const)("keeps authored defaults, filled variables and context in %s", async (format) => {
    const output = await exportPrompt(template, format, { APP: "Demo", ENV: "" }, "Private notes");
    expect(output).toContain("Review Demo for staging. Keep {{OPTIONAL}} visible.");
    expect(output).toContain("**Context:**\nPrivate notes");
    expect(output).not.toContain("{{APP}}");
    expect(output).not.toContain("{{ENV}}");
  });

  it("rejects required fields and invalid options with the shared API error details", async () => {
    await expect(exportPrompt(template, "skill", { APP: "  ", ENV: "invalid" }, ""))
      .rejects.toMatchObject({
        code: "invalid_variables",
        status: 400,
        details: { missing: ["APP"], invalid: [{ name: "ENV", message: expect.any(String) }] },
      });
  });

  it("rejects invalid shapes, unsupported formats and missing prompts locally", async () => {
    for (const input of [
      { promptId: template.id, format: "skill", variables: { APP: 12 } },
      { promptId: template.id, format: "skill", variables: ["Demo"] },
      { promptId: template.id, format: "html" },
      { promptId: template.id, format: "md", unexpected: "value" },
    ]) {
      await expect(compileExport(input)).rejects.toMatchObject({ code: "bad_request", status: 400 });
    }
    await expect(compileExport({ promptId: "missing-prompt", format: "md" }))
      .rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("enforces the UTF-8 byte cap even when Unicode fits the character cap", async () => {
    await expect(exportPrompt(template, "skill", { APP: "Demo" }, "🚀".repeat(70000)))
      .rejects.toMatchObject({ code: "payload_too_large", status: 413 });
  });

  it("applies the 200 KB field limit to both file variables and pasted context", async () => {
    const oversized = "é".repeat(MAX_PROMPT_TEXT_BYTES / 2 + 1);
    // These drafts fit the 256 KB total cap; the per-field byte limit still applies.
    await expect(exportPrompt(template, "skill", { APP: "Demo" }, oversized))
      .rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    await expect(exportPrompt(template, "skill", { APP: oversized }, ""))
      .rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    expect(() => validatePromptDraftSize(template.id, { APP: oversized }, ""))
      .toThrow("Variable APP must be 200 KB or smaller.");
    expect(() => validatePromptDraftSize(template.id, {}, "é".repeat(MAX_PROMPT_TEXT_BYTES / 2)))
      .not.toThrow();
  });

  it("blocks combined manual inputs above the export budget before a copy", () => {
    expect(() => validatePromptDraftSize(template.id, { APP: "a".repeat(140 * 1024) }, "b".repeat(140 * 1024)))
      .toThrow("The combined prompt inputs must be smaller than 256 KB.");
  });

  it("keeps shell expressions literal when bash reads an exported install heredoc", async () => {
    const context = "$(printf EXPANDED)\n`printf EXPANDED`\n$HOME\nJFP_SKILL\nJFP_SKILL_1\n\"quoted\"";
    const script = await exportPrompt(template, "install", { APP: "Demo" }, context);
    const skill = await exportPrompt(template, "skill", { APP: "Demo" }, context);
    expect(script).toContain("<< 'JFP_SKILL_2'");
    // Capture the exact exported HEREDOC on stdout instead of writing a user's
    // skills directory. Bash still performs the real quoting and expansion.
    const heredocAt = script.indexOf(" << ");
    expect(heredocAt).toBeGreaterThan(0);
    const result = spawnSync("bash", [], { input: `cat${script.slice(heredocAt)}`, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${skill}\n`);
    expect(result.stdout).toContain(context);
  });

  it("checks even the random fallback for a delimiter collision", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(uuid);
    const candidate = `JFP_SKILL_${uuid.replace(/-/g, "")}`;
    const content = ["JFP_SKILL", ...Array.from({ length: 100 }, (_, i) => `JFP_SKILL_${i + 1}`), candidate, `${candidate}_`].join("\n");
    const delimiter = getUniqueDelimiter(content);
    expect(content).not.toContain(delimiter);
    expect(delimiter).toMatch(/^JFP_SKILL_[a-f0-9]+_+$/);
  });

  it("retains the API's deterministic safe filename for an unusual prompt id", async () => {
    expect(await safeExportId("$$$")).toBe("prompt-be75445c");
    expect(await safeExportId("../../review")).toBe("review");
  });
});

describe("offline workflow exports", () => {
  it.each(["md", "skill"] as const)("exports ordered, repeated prompts and handoff notes as %s", async (format) => {
    const exported = await compileExport({ workflow, format });
    expect(exported.filename).toBe(format === "skill" ? "SKILL.md" : "offline-review.md");
    let previousPosition = -1;
    for (const [index, step] of workflow.steps.entries()) {
      const prompt = getPrompt(step.promptId)!;
      const position = exported.content.indexOf(`### Step ${index + 1}: ${prompt.title}`);
      expect(position).toBeGreaterThan(previousPosition);
      expect(exported.content).toContain(prompt.content);
      expect(exported.content).toContain(step.note);
      previousPosition = position;
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("preserves curated provenance but does not invent a permalink for a custom draft", async () => {
    const curated = workflows[0];
    const published = await compileExport({ workflow: curated, format: "skill" });
    expect(published.content).toContain(`source: https://jeffreysprompts.com/workflows/${curated.id}\n`);
    const draft = await compileExport({ workflow: { ...curated, title: "A custom draft" }, format: "skill" });
    expect(draft.content).toContain("source: https://jeffreysprompts.com/workflows\n");
    expect(draft.content).not.toContain(`/workflows/${curated.id}`);
  });

  it("rejects missing steps, duplicates and unsafe ids before creating a download", async () => {
    for (const invalid of [
      { ...workflow, id: "../../unsafe" },
      { ...workflow, steps: [] },
      { ...workflow, steps: [workflow.steps[0], workflow.steps[0]] },
    ]) {
      await expect(compileExport({ workflow: invalid, format: "md" }))
        .rejects.toMatchObject({ code: "bad_request" });
    }
    await expect(compileExport({ workflow: { ...workflow, steps: [{ id: "first", promptId: "missing", note: "" }] }, format: "skill" }))
      .rejects.toMatchObject({ code: "not_found", details: { missing: ["missing"] } });
  });

  it.each(["md", "skill"] as const)("uses one authoritative catalog for every %s workflow step", async (format) => {
    const updated = { ...getPrompt("idea-wizard")!, title: "Updated idea wizard", content: "Latest revision content" };
    const fresh = { ...template, id: "new-workflow-member", title: "New workflow member" };
    const draft = {
      ...workflow,
      steps: [
        { id: "first", promptId: updated.id, note: "Start here" },
        { id: "second", promptId: fresh.id, note: "Use the first result" },
        { id: "third", promptId: updated.id, note: "Repeat with new context" },
      ],
    };
    const snapshot = new Map([[updated.id, updated], [fresh.id, fresh]]);
    const exported = await compileExport({ workflow: draft, format }, snapshot);
    expect(exported.content).toContain("### Step 1: Updated idea wizard");
    expect(exported.content).toContain("### Step 2: New workflow member");
    expect(exported.content).toContain("### Step 3: Updated idea wizard");
    expect(exported.content.split(updated.content)).toHaveLength(3);
    expect(exported.content).toContain(fresh.content);
    expect(exported.content).not.toContain(getPrompt(updated.id)!.content);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    await expect(compileExport({ workflow: draft, format }, new Map([[fresh.id, fresh]])))
      .rejects.toMatchObject({ code: "not_found", details: { missing: [updated.id] } });
  });

  it("downloads a local document and releases the temporary Blob URL", async () => {
    vi.useFakeTimers();
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:offline-workflow");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let filename = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      filename = this.download;
    });
    await downloadWorkflow(workflow, "skill");
    expect(filename).toBe("SKILL.md");
    expect(await (createUrl.mock.calls[0][0] as Blob).text()).toContain("### Step 3:");
    expect(document.querySelector('a[href="blob:offline-workflow"]')).toBeNull();
    expect(revokeUrl).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeUrl).toHaveBeenCalledWith("blob:offline-workflow");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe("offline basket exports", () => {
  it("exports one Markdown document directly", async () => {
    const exported = await exportPromptCollection(["idea-wizard"], "md");
    expect(exported.filename).toBe("idea-wizard.md");
    expect(exported.blob.type).toContain("text/markdown");
    expect(await exported.blob.text()).toContain(getPrompt("idea-wizard")!.content);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(["md", "skill"] as const)("creates a usable %s ZIP without a server", async (format) => {
    const ids = ["idea-wizard", "readme-reviser"];
    const exported = await exportPromptCollection(ids, format);
    expect(exported.filename).toBe(format === "skill" ? "skills.zip" : "prompts.zip");
    const zip = await JSZip.loadAsync(await exported.blob.arrayBuffer());
    for (const id of ids) {
      const file = zip.file(format === "skill" ? `${id}/SKILL.md` : `${id}.md`);
      expect(file).not.toBeNull();
      expect(await file!.async("string")).toContain(getPrompt(id)!.content);
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects oversized or incomplete selections instead of silently exporting a subset", async () => {
    await expect(exportPromptCollection([], "md")).rejects.toMatchObject({ code: "bad_request" });
    await expect(exportPromptCollection(Array(201).fill("idea-wizard"), "skill")).rejects.toMatchObject({ code: "bad_request" });
    await expect(exportPromptCollection(["idea-wizard", "missing"], "skill")).rejects.toMatchObject({ code: "not_found" });
  });
});

import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { exportPromptCollection } from "./prompt-export";

const freshPrompt: Prompt = {
  ...prompts[0],
  id: "new-catalog-template",
  title: "New catalog template",
  content: "Use this newly published template to inspect {{PROJECT}} carefully.",
  variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
};

afterEach(() => vi.unstubAllGlobals());

describe("basket exports from a refreshed catalog", () => {
  it("exports a newly fetched prompt as Markdown with no network access", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetch);
    const { blob, filename } = await exportPromptCollection(
      [freshPrompt.id], "md", new Map([[freshPrompt.id, freshPrompt]])
    );

    expect(filename).toBe(`${freshPrompt.id}.md`);
    const markdown = await blob.text();
    expect(markdown).toContain(freshPrompt.title);
    expect(markdown).toContain(freshPrompt.content);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("puts live template content and metadata in a real offline Skills ZIP", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetch);
    const { blob, filename } = await exportPromptCollection(
      [freshPrompt.id], "skill", new Map([[freshPrompt.id, freshPrompt]])
    );
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const skill = await zip.file(`${freshPrompt.id}/SKILL.md`)!.async("string");

    expect(filename).toBe("skills.zip");
    expect(skill).toContain(freshPrompt.content);
    expect(skill).toContain("PROJECT");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses updated prompt data instead of an older embedded record with the same ID", async () => {
    const updated = { ...freshPrompt, id: prompts[0].id };
    const { blob } = await exportPromptCollection([updated.id], "md", new Map([[updated.id, updated]]));

    expect(await blob.text()).toContain(freshPrompt.content);
    expect(await blob.text()).not.toContain(prompts[0].content);
  });

  it("does not resurrect embedded records missing from an explicitly supplied snapshot", async () => {
    await expect(exportPromptCollection([prompts[0].id], "md", new Map())).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

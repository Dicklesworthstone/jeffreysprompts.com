import { describe, expect, it } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import {
  buildContributionPrompt,
  contributionDraftFromPrompt,
  createContributionDraft,
  getContributionVariables,
  restoreContributionDraft,
  type ContributionDraft,
} from "./contribution-draft";

const imported: Prompt = {
  id: "personal-review",
  title: "  Personal review  ",
  description: "  Review a private project without changing its reusable definition.  ",
  category: "testing",
  tags: ["review", "release", "review"],
  author: "  Original author  ",
  twitter: "@original_author",
  version: "3.2.1",
  featured: false,
  difficulty: "advanced",
  estimatedTokens: 321.5,
  created: "2025-02-03",
  updatedAt: "2026-12-14",
  content: "  Review {{PROJECT}} in {{MODE}} mode.\nRead {{NOTES}}, {{PATCH}}, and {{ROOT}}.\nRepeat {{PROJECT}}; keep {{UNDECLARED}} literal.\n\n",
  // Imported declaration order need not match placeholder order.
  variables: [
    {
      name: "MODE", label: "  Review mode  ", description: " Keep both lines.\nAnd this one. ",
      type: "select", options: [" brief ", "long\nform"], default: "long\nform",
    },
    {
      name: "PROJECT", label: "Project", type: "text", required: true,
      default: "  Authored default  ", description: "  Keep my spacing.  ",
    },
    { name: "NOTES", label: "Notes", type: "multiline", required: false, default: "\nFirst\nSecond\n" },
    { name: "PATCH", label: "Patch", type: "file", default: "" },
    { name: "ROOT", label: "Root", type: "path" },
    { name: "REFERENCE", label: "Unused reference", type: "text", default: "Keep this declaration" },
  ],
  whenToUse: [" Before a release ", "A single list element\nwith a second line", ""],
  tips: ["Keep this trailing newline.\n", "", "  Literal spaces  "],
  examples: ["An example\nwith two lines", ""],
  changelog: [{
    version: "3.2.1", date: "2026-12-14", type: "improvement",
    summary: "Retain the imported definition.\nIncluding its context.",
  }],
};

const fallback = createContributionDraft("2026-12-14");

function persistAndRestore(draft: unknown): ContributionDraft {
  return restoreContributionDraft(JSON.parse(JSON.stringify(draft)), fallback);
}

function exported(prompt: Prompt): unknown {
  // Editable JSON omits undefined optional properties.
  return JSON.parse(JSON.stringify(prompt));
}

describe("contribution draft definition fidelity", () => {
  it("round-trips imported metadata, version, literal list elements and all variable definitions", () => {
    const original = JSON.stringify(imported);
    const draft = persistAndRestore(contributionDraftFromPrompt(imported));
    expect(draft).not.toBe(fallback);
    expect(draft.version).toBe("3.2.1");
    expect(draft.created).toBe("2025-02-03");

    const result = buildContributionPrompt(draft);
    expect(result).toEqual(imported);
    expect(result.variables?.map((variable) => variable.name)).toEqual([
      "MODE", "PROJECT", "NOTES", "PATCH", "ROOT", "REFERENCE",
    ]);
    expect(result.variables?.[0]).not.toHaveProperty("required");
    expect(result.variables?.[3].default).toBe("");
    expect(result.variables?.[4]).not.toHaveProperty("default");
    expect(result.variables?.some((variable) => variable.name === "UNDECLARED")).toBe(false);
    expect(result.whenToUse?.[1]).toBe("A single list element\nwith a second line");
    expect(result.tips?.[1]).toBe("");
    expect(JSON.stringify(imported)).toBe(original);
  });

  it("keeps omitted optional metadata and undeclared template placeholders omitted", () => {
    const minimal: Prompt = {
      id: "minimal-template", title: "Minimal template", description: "A reusable template without metadata.",
      category: "workflow", tags: ["template"], author: "Author", version: "0.4.0",
      created: "2025-01-01", content: "Preserve {{UNDECLARED}} and its repeated {{UNDECLARED}} placeholder.\n",
    };
    const draft = persistAndRestore(contributionDraftFromPrompt(minimal));
    expect(exported(buildContributionPrompt(draft))).toEqual(minimal);
    expect(exported(buildContributionPrompt({ ...draft, title: "Renamed template" })))
      .toEqual({ ...minimal, title: "Renamed template" });

    const explicitEmpty = { ...minimal, variables: [] };
    const emptyDraft = contributionDraftFromPrompt(explicitEmpty);
    const content = minimal.content + "Keep this additional instruction.\n";
    expect(exported(buildContributionPrompt({ ...emptyDraft, content })))
      .toEqual({ ...explicitEmpty, content });
  });

  const edits: Array<{ name: string; draft: Partial<ContributionDraft>; expected: Partial<Prompt> }> = [
    { name: "title", draft: { title: "  Renamed review  " }, expected: { title: "Renamed review" } },
    { name: "description", draft: { description: "  An edited description.  " }, expected: { description: "An edited description." } },
    { name: "author", draft: { author: "  New author  " }, expected: { author: "New author" } },
    { name: "category", draft: { category: "debugging" }, expected: { category: "debugging" } },
    { name: "version", draft: { version: "4.0.0" }, expected: { version: "4.0.0" } },
    { name: "tags", draft: { tagsInput: " revised, revised, release " }, expected: { tags: ["revised", "release"] } },
    { name: "usage list", draft: { whenToUseInput: " First case \n\n Second case \n" }, expected: { whenToUse: ["First case", "Second case"] } },
    { name: "tips", draft: { tipsInput: " First tip \n\n Second tip \n" }, expected: { tips: ["First tip", "Second tip"] } },
  ];
  it.each(edits)("changes only the edited $name field", ({ draft: changes, expected }) => {
    const before = JSON.stringify(imported);
    const draft = contributionDraftFromPrompt(imported);
    const result = buildContributionPrompt(persistAndRestore({ ...draft, ...changes }));
    expect(result).toEqual({ ...imported, ...expected });
    expect(JSON.stringify(imported)).toBe(before);
  });

  it("changes one variable property without normalizing literals or declaring unrelated placeholders", () => {
    const before = JSON.stringify(imported);
    const draft = contributionDraftFromPrompt(imported);
    const changed = {
      ...draft,
      variables: draft.variables.map((variable) => variable.name === "MODE"
        ? { ...variable, label: " Updated mode label " } : variable),
    };
    const result = buildContributionPrompt(persistAndRestore(changed));
    expect(result).toEqual({
      ...imported,
      variables: imported.variables!.map((variable) => variable.name === "MODE"
        ? { ...variable, label: "Updated mode label" } : variable),
    });
    expect(result.variables?.[0].options).toEqual([" brief ", "long\nform"]);
    expect(result.variables?.[0].default).toBe("long\nform");
    expect(result.variables?.[0]).not.toHaveProperty("required");
    expect(result.variables?.some((variable) => variable.name === "UNDECLARED")).toBe(false);
    expect(JSON.stringify(imported)).toBe(before);
  });

  it("keeps an explicitly edited default literal without changing other variable metadata", () => {
    const draft = contributionDraftFromPrompt(imported);
    const defaultValue = "  Edited authored default\nwith a trailing newline.\n";
    const result = buildContributionPrompt(persistAndRestore({
      ...draft,
      variables: draft.variables.map((variable) => variable.name === "PROJECT"
        ? { ...variable, defaultValue } : variable),
    }));
    expect(result).toEqual({
      ...imported,
      variables: imported.variables!.map((variable) => variable.name === "PROJECT"
        ? { ...variable, default: defaultValue } : variable),
    });
  });

  it("removes a formerly used declaration while retaining imported unused definitions", () => {
    const draft = contributionDraftFromPrompt(imported);
    const content = imported.content.replace("{{ROOT}}", "the repository");
    const result = buildContributionPrompt(persistAndRestore({ ...draft, content }));
    expect(result).toEqual({
      ...imported,
      content,
      variables: imported.variables!.filter((variable) => variable.name !== "ROOT"),
    });
    expect(result.variables?.find((variable) => variable.name === "REFERENCE"))
      .toEqual(imported.variables?.find((variable) => variable.name === "REFERENCE"));
  });

  it("shares one declaration per repeated placeholder when authoring a new prompt", () => {
    const content = "Review {{PROJECT}} with {{MODE}}. Recheck {{PROJECT}} and {{MODE}} afterward.\n";
    const definitions = getContributionVariables(content, []);
    const draft: ContributionDraft = {
      ...createContributionDraft("2026-12-14"),
      title: "Repeated input review", description: "Use each reusable input consistently.",
      tagsInput: "review, review", content,
      variables: definitions.map((variable) => variable.name === "MODE"
        ? { ...variable, type: "select" as const, optionsText: " brief \n detailed ", defaultValue: "detailed" }
        : { ...variable, defaultValue: "  Authored project  " }),
    };
    const result = buildContributionPrompt(persistAndRestore(draft));
    expect(result.id).toBe("repeated-input-review");
    expect(result.version).toBe("1.0.0");
    expect(result.tags).toEqual(["review"]);
    expect(result.content).toBe(content);
    expect(result.variables).toEqual([
      { name: "PROJECT", label: "Project", type: "text", required: true, default: "  Authored project  " },
      { name: "MODE", label: "Mode", type: "select", required: true, options: ["brief", "detailed"], default: "detailed" },
    ]);
  });

  it("can explicitly define an imported placeholder and adds definitions for new placeholders", () => {
    const draft = contributionDraftFromPrompt(imported);
    const content = imported.content + "Include {{EXTRA}} in the review.\n";
    const result = buildContributionPrompt(persistAndRestore({
      ...draft,
      content,
      variables: [...draft.variables, {
        name: "UNDECLARED", label: "Explicit input", type: "multiline", required: false,
        description: "", optionsText: "", defaultValue: "",
      }],
    }));
    expect(result).toEqual({
      ...imported,
      content,
      variables: [...imported.variables!,
        { name: "UNDECLARED", label: "Explicit input", type: "multiline", required: false },
        { name: "EXTRA", label: "Extra", type: "text", required: true },
      ],
    });
  });

  it("keeps the same definition ID for independent personal copies without exporting their record IDs", () => {
    const firstReference = {
      id: "6cc3c472-663d-466a-aac1-15adff16c275",
      revision: "a46528e9-ecc9-4a28-b8ed-fae65cc6f656",
    };
    const secondReference = {
      id: "c3ff4c56-c9e2-4091-b628-3e4565bac9de",
      revision: "a8f4c19a-6eb3-4eeb-9ba3-d18e5393fbec",
    };
    const first = persistAndRestore(contributionDraftFromPrompt(imported, firstReference));
    const second = persistAndRestore(contributionDraftFromPrompt(imported, secondReference));
    expect(first.personalReference).toEqual(firstReference);
    expect(second.personalReference).toEqual(secondReference);
    const firstPrompt = buildContributionPrompt(first);
    const secondPrompt = buildContributionPrompt({ ...second, title: "Independent copy" });
    expect(firstPrompt.id).toBe(imported.id);
    expect(secondPrompt.id).toBe(imported.id);
    expect(firstPrompt).not.toHaveProperty("personalReference");
    expect(secondPrompt).not.toHaveProperty("personalReference");
    expect(firstPrompt).not.toHaveProperty("sourcePrompt");
    expect(secondPrompt).toEqual({ ...imported, title: "Independent copy" });
  });

  it("migrates older drafts without a version to 1.0.0 while keeping incomplete editing text", () => {
    const legacy: Record<string, unknown> = {
      ...createContributionDraft("2024-10-11"),
      title: " Unfinished title ", description: "",
      content: "An unfinished {{PROJECT}} template.\n\n", tipsInput: " First tip\n",
      variables: [{
        name: "PROJECT", label: "", type: "text", required: false,
        description: " Unfinished description\n", optionsText: "", defaultValue: "",
      }],
    };
    delete legacy.version;
    const restored = persistAndRestore(legacy);
    expect(restored).not.toBe(fallback);
    expect(restored).toEqual({ ...legacy, version: "1.0.0" });
    expect(buildContributionPrompt(restored).version).toBe("1.0.0");
  });

  it("does not persist or export prepared values, context or rendered content", () => {
    const draft = contributionDraftFromPrompt(imported);
    const restored = persistAndRestore({
      ...draft,
      values: { PROJECT: "PRIVATE_PREPARED_PROJECT" },
      preparedValues: { MODE: "PRIVATE_PREPARED_MODE" },
      additionalContext: "PRIVATE_PREPARED_CONTEXT",
      preparedContent: "PRIVATE_RENDERED_CONTENT",
      sourcePrompt: {
        ...imported,
        values: { PROJECT: "PRIVATE_SOURCE_VALUE" },
        context: "PRIVATE_SOURCE_CONTEXT",
        preparedContent: "PRIVATE_SOURCE_RENDERED",
        variables: imported.variables!.map((variable) => ({
          ...variable, value: "PRIVATE_VARIABLE_VALUE",
        })),
      },
    });
    expect(restored).not.toBe(fallback);
    const result = buildContributionPrompt(restored);
    expect(result).toEqual(imported);
    for (const value of [restored, result]) {
      expect(JSON.stringify(value)).not.toContain("PRIVATE_");
      expect(value).not.toHaveProperty("preparedValues");
      expect(value).not.toHaveProperty("additionalContext");
      expect(value).not.toHaveProperty("preparedContent");
    }
  });
});

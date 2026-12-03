import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { MAX_PROMPT_TEXT_BYTES } from "./export-request";
import { getPromptCopyContent, normalizePromptVariables } from "./prompt-copy";

const template: Prompt = {
  ...prompts[0],
  id: "live-copy-template",
  content: "Review {{PROJECT}} in {{MODE}} mode.",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "MODE", label: "Mode", type: "select", options: ["quick", "deep"], default: "quick" },
  ],
};

function save(values: unknown) {
  localStorage.setItem(`jfp-vars-${template.id}`, JSON.stringify(values));
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("quick-copy preparation", () => {
  it("keeps plain prompt copying independent of storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    expect(getPromptCopyContent(prompts[0])).toBe(prompts[0].content);
  });

  it("reads the latest saved values and renders defaults from the displayed revision", () => {
    save({ PROJECT: "First project" });
    expect(getPromptCopyContent(template)).toBe("Review First project in quick mode.");
    save({ PROJECT: "Updated project", MODE: "deep", RETIRED_FIELD: "Old context" });
    expect(getPromptCopyContent(template)).toBe("Review Updated project in deep mode.");
    expect(getPromptCopyContent({ ...template, content: "Updated instructions for {{PROJECT}}." }))
      .toBe("Updated instructions for Updated project.");
  });

  it.each([{}, { PROJECT: "  " }, { PROJECT: 0 }, { PROJECT: "Demo", MODE: "invalid" }])(
    "requires preparation for missing or invalid stored values: %j", (values) => {
      save(values);
      expect(getPromptCopyContent(template)).toBeNull();
    }
  );

  it("preserves string zero and intentionally empty optional values", () => {
    save({ PROJECT: "0", MODE: "", OPTIONAL: "" });
    expect(getPromptCopyContent({ ...template, content: "{{PROJECT}} {{MODE}}{{OPTIONAL}}" }))
      .toBe("0 quick");
  });

  it("does not copy undeclared, unresolved placeholders before the editor is opened", () => {
    expect(getPromptCopyContent({ ...template, variables: undefined })).toBeNull();
    save({ PROJECT: "Acme", MODE: "deep" });
    expect(getPromptCopyContent({ ...template, variables: undefined }))
      .toBe("Review Acme in deep mode.");
  });

  it("preserves placeholder-like text in a supplied value without recursive substitution", () => {
    save({ PROJECT: "{{OTHER}}", MODE: "deep" });
    expect(getPromptCopyContent(template)).toBe("Review {{OTHER}} in deep mode.");
  });

  it("opens the editor for file inputs even when previous file contents are saved", () => {
    save({ PROJECT: "Private file contents" });
    const filePrompt: Prompt = {
      ...template,
      variables: [{ name: "PROJECT", label: "Project file", type: "file", required: true }],
      content: "Inspect {{PROJECT}}.",
    };
    expect(getPromptCopyContent(filePrompt)).toBeNull();
  });

  it("enforces UTF-8 per-field and combined draft limits", () => {
    save({ PROJECT: "é".repeat(MAX_PROMPT_TEXT_BYTES / 2 + 1) });
    expect(getPromptCopyContent(template)).toBeNull();
    save({ PROJECT: "a".repeat(140_000), EXTRA: "b".repeat(140_000) });
    expect(getPromptCopyContent({ ...template, content: "{{PROJECT}} {{EXTRA}}" })).toBeNull();
  });

  it.each(["null", "[]", '"wrong shape"', "{broken"])(
    "recovers from corrupt stored drafts (%s) without copying unresolved content", (stored) => {
      localStorage.setItem(`jfp-vars-${template.id}`, stored);
      expect(getPromptCopyContent(template)).toBeNull();
      expect(getPromptCopyContent({
        ...template,
        variables: [
          { name: "PROJECT", label: "Project", type: "text", required: true, default: "Example" },
          template.variables![1],
        ],
      })).toBe("Review Example in quick mode.");
    }
  );

  it("uses defaults when browser storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    expect(getPromptCopyContent({
      ...template,
      content: "Use {{MODE}} mode.",
      variables: [template.variables![1]],
    })).toBe("Use quick mode.");
  });
});

describe("stored variable normalization", () => {
  it("keeps only string values used by the current prompt, including inferred fields", () => {
    expect(normalizePromptVariables({ ...template, content: "{{PROJECT}} {{EXTRA}}" }, {
      PROJECT: "Demo", EXTRA: "Context", MODE: 1, UNUSED: "discarded", OBJECT: {},
    })).toEqual({ PROJECT: "Demo", EXTRA: "Context" });
  });

  it("treats prototype-shaped variable names as literal own properties", () => {
    const prompt = { ...template, variables: undefined, content: "{{constructor}} {{__proto__}}" };
    const saved = JSON.parse('{"constructor":"constructor text","__proto__":"prototype text"}');
    save(saved);
    const normalized = normalizePromptVariables(prompt, saved);
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
    expect(getPromptCopyContent(prompt)).toBe("constructor text prototype text");
    expect(normalizePromptVariables(prompt, Object.create({ constructor: "inherited" }))).toEqual({});
  });
});

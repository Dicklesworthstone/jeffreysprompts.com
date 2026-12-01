/**
 * Unit tests for packages/core/src/template/render.ts and variables.ts
 * Tests template rendering, variable extraction, and variable helpers.
 * No mocks - all pure functions.
 */

import { describe, it, expect } from "bun:test";
import {
  renderPrompt,
  extractVariables,
  getMissingVariables,
  getDefaultValue,
  validatePromptVariables,
} from "../../src/template/render";
import {
  getPromptVariables,
  getDynamicDefaults,
  formatVariableName,
  getVariablePlaceholder,
} from "../../src/template/variables";
import type { Prompt, PromptVariable } from "../../src/prompts/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makePrompt(content: string, variables?: PromptVariable[]): Prompt {
  return {
    id: "test-template",
    title: "Test Template",
    description: "A test prompt for template rendering",
    category: "testing",
    tags: ["test"],
    author: "Test",
    version: "1.0.0",
    created: "2026-01-01",
    content,
    variables,
  };
}

// ---------------------------------------------------------------------------
// renderPrompt
// ---------------------------------------------------------------------------

describe("renderPrompt", () => {
  it("substitutes single variable", () => {
    const prompt = makePrompt("Hello {{NAME}}!");
    const result = renderPrompt(prompt, { NAME: "World" });
    expect(result).toBe("Hello World!");
  });

  it("substitutes multiple variables", () => {
    const prompt = makePrompt("{{GREETING}} {{NAME}}, welcome to {{PLACE}}.");
    const result = renderPrompt(prompt, {
      GREETING: "Hello",
      NAME: "Alice",
      PLACE: "Wonderland",
    });
    expect(result).toBe("Hello Alice, welcome to Wonderland.");
  });

  it("preserves unmatched placeholders", () => {
    const prompt = makePrompt("Hello {{NAME}}, your role is {{ROLE}}.");
    const result = renderPrompt(prompt, { NAME: "Bob" });
    expect(result).toBe("Hello Bob, your role is {{ROLE}}.");
  });

  it("handles content with no variables", () => {
    const prompt = makePrompt("No variables here.");
    const result = renderPrompt(prompt);
    expect(result).toBe("No variables here.");
  });

  it("applies default values from variables definition", () => {
    const prompt = makePrompt("Project: {{PROJECT_NAME}}", [
      {
        name: "PROJECT_NAME",
        label: "Project",
        type: "text",
        default: "MyProject",
      },
    ]);
    const result = renderPrompt(prompt);
    expect(result).toBe("Project: MyProject");
  });

  it("provided values override defaults", () => {
    const prompt = makePrompt("Project: {{PROJECT_NAME}}", [
      {
        name: "PROJECT_NAME",
        label: "Project",
        type: "text",
        default: "MyProject",
      },
    ]);
    const result = renderPrompt(prompt, { PROJECT_NAME: "CustomProject" });
    expect(result).toBe("Project: CustomProject");
  });

  it("handles whitespace in placeholders", () => {
    const prompt = makePrompt("Hello {{ NAME }} and {{  ROLE  }}!");
    const result = renderPrompt(prompt, { NAME: "Test", ROLE: "Admin" });
    expect(result).toBe("Hello Test and Admin!");
  });

  it("handles empty string values", () => {
    const prompt = makePrompt("Value: {{KEY}}.");
    const result = renderPrompt(prompt, { KEY: "" });
    expect(result).toBe("Value: .");
  });

  it("substitutes same variable multiple times", () => {
    const prompt = makePrompt("{{X}} and {{X}} again");
    const result = renderPrompt(prompt, { X: "hello" });
    expect(result).toBe("hello and hello again");
  });

  it("never substitutes inherited object properties", () => {
    const prompt = makePrompt("{{constructor}} {{toString}} {{__proto__}}");
    expect(renderPrompt(prompt)).toBe(prompt.content);
    expect(renderPrompt(prompt, JSON.parse('{"__proto__":"literal","constructor":"value"}')))
      .toBe("value {{toString}} literal");
  });

  it("uses authored defaults when a field is left empty", () => {
    const prompt = makePrompt("{{NAME}}", [
      { name: "NAME", label: "Name", type: "text", default: "Default", required: true },
    ]);
    expect(renderPrompt(prompt, { NAME: "" })).toBe("Default");
    expect(getMissingVariables(prompt, { NAME: "" })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// extractVariables
// ---------------------------------------------------------------------------

describe("extractVariables", () => {
  it("extracts single variable", () => {
    expect(extractVariables("Hello {{NAME}}")).toEqual(["NAME"]);
  });

  it("extracts multiple variables", () => {
    const vars = extractVariables("{{A}} and {{B}} and {{C}}");
    expect(vars).toContain("A");
    expect(vars).toContain("B");
    expect(vars).toContain("C");
    expect(vars.length).toBe(3);
  });

  it("deduplicates variables", () => {
    const vars = extractVariables("{{X}} and {{X}} again");
    expect(vars).toEqual(["X"]);
  });

  it("returns empty array for no variables", () => {
    expect(extractVariables("No variables here")).toEqual([]);
  });

  it("handles whitespace in placeholders", () => {
    const vars = extractVariables("{{ NAME }} and {{  ROLE  }}");
    expect(vars).toContain("NAME");
    expect(vars).toContain("ROLE");
  });

  it("handles variables with underscores", () => {
    const vars = extractVariables("{{MY_VAR_NAME}}");
    expect(vars).toEqual(["MY_VAR_NAME"]);
  });

  it("handles variables with numbers", () => {
    const vars = extractVariables("{{VAR1}} and {{VAR2}}");
    expect(vars).toContain("VAR1");
    expect(vars).toContain("VAR2");
  });

  it("handles empty string", () => {
    expect(extractVariables("")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// getMissingVariables
// ---------------------------------------------------------------------------

describe("getMissingVariables", () => {
  it("returns empty when all required vars provided", () => {
    const prompt = makePrompt("{{NAME}}", [
      { name: "NAME", label: "Name", type: "text", required: true },
    ]);
    expect(getMissingVariables(prompt, { NAME: "value" })).toEqual([]);
  });

  it("returns missing required variables", () => {
    const prompt = makePrompt("{{NAME}} {{ROLE}}", [
      { name: "NAME", label: "Name", type: "text", required: true },
      { name: "ROLE", label: "Role", type: "text", required: true },
    ]);
    expect(getMissingVariables(prompt, { NAME: "value" })).toEqual(["ROLE"]);
  });

  it("ignores optional variables", () => {
    const prompt = makePrompt("{{NAME}} {{OPT}}", [
      { name: "NAME", label: "Name", type: "text", required: true },
      { name: "OPT", label: "Optional", type: "text" },
    ]);
    expect(getMissingVariables(prompt, { NAME: "value" })).toEqual([]);
  });

  it("considers default values as satisfying requirement", () => {
    const prompt = makePrompt("{{NAME}}", [
      {
        name: "NAME",
        label: "Name",
        type: "text",
        required: true,
        default: "default-name",
      },
    ]);
    expect(getMissingVariables(prompt, {})).toEqual([]);
  });

  it("considers empty string as not satisfying requirement", () => {
    const prompt = makePrompt("{{NAME}}", [
      { name: "NAME", label: "Name", type: "text", required: true },
    ]);
    expect(getMissingVariables(prompt, { NAME: "" })).toEqual(["NAME"]);
  });

  it("returns empty for prompts with no variables", () => {
    const prompt = makePrompt("No variables");
    expect(getMissingVariables(prompt, {})).toEqual([]);
  });

  it("requires meaningful values and does not accept inherited properties", () => {
    const prompt = makePrompt("{{NAME}} {{constructor}}", [
      { name: "NAME", label: "Name", type: "text", required: true, default: "Default" },
      { name: "constructor", label: "Constructor", type: "text", required: true },
    ]);
    expect(getMissingVariables(prompt, { NAME: " \n\t" })).toEqual(["NAME", "constructor"]);
  });
});

describe("validatePromptVariables", () => {
  const prompt = makePrompt("Deploy {{APP}} to {{ENV}}", [
    { name: "APP", label: "Application", type: "text", required: true },
    { name: "ENV", label: "Environment", type: "select", options: ["staging", "production"], default: "staging" },
  ]);

  it("reports missing required fields and invalid select choices together", () => {
    const result = validatePromptVariables(prompt, { ENV: "prod" });
    expect(result.missing).toEqual(["APP"]);
    expect(result.invalid).toEqual([
      { name: "ENV", message: "Environment: choose one of staging, production" },
    ]);
  });

  it("validates defaults and explicit options using the rendered values", () => {
    expect(validatePromptVariables(prompt, { APP: "Demo", ENV: "" }))
      .toEqual({ missing: [], invalid: [] });
    expect(renderPrompt(prompt, { APP: "Demo", ENV: "" })).toBe("Deploy Demo to staging");
    expect(validatePromptVariables(prompt, { APP: "Demo", ENV: "production" }))
      .toEqual({ missing: [], invalid: [] });
  });
});

// ---------------------------------------------------------------------------
// getDefaultValue
// ---------------------------------------------------------------------------

describe("getDefaultValue", () => {
  it("returns default when defined", () => {
    const prompt = makePrompt("{{X}}", [
      { name: "X", label: "X", type: "text", default: "hello" },
    ]);
    expect(getDefaultValue(prompt, "X")).toBe("hello");
  });

  it("returns undefined when variable has no default", () => {
    const prompt = makePrompt("{{X}}", [
      { name: "X", label: "X", type: "text" },
    ]);
    expect(getDefaultValue(prompt, "X")).toBeUndefined();
  });

  it("returns undefined for non-existent variable", () => {
    const prompt = makePrompt("{{X}}", [
      { name: "X", label: "X", type: "text" },
    ]);
    expect(getDefaultValue(prompt, "Y")).toBeUndefined();
  });

  it("returns undefined when prompt has no variables", () => {
    const prompt = makePrompt("No vars");
    expect(getDefaultValue(prompt, "X")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// getDynamicDefaults
// ---------------------------------------------------------------------------

describe("getDynamicDefaults", () => {
  it("sets CWD and PROJECT_NAME when cwd provided", () => {
    const defaults = getDynamicDefaults("/home/user/my-project");
    expect(defaults.CWD).toBe("/home/user/my-project");
    expect(defaults.PROJECT_NAME).toBe("my-project");
  });

  it("returns empty object when no cwd", () => {
    const defaults = getDynamicDefaults();
    expect(Object.keys(defaults).length).toBe(0);
  });

  it("handles trailing slashes", () => {
    const defaults = getDynamicDefaults("/home/user/project/");
    expect(defaults.PROJECT_NAME).toBe("project");
  });

  it("handles nested paths", () => {
    const defaults = getDynamicDefaults("/a/b/c/d/e");
    expect(defaults.PROJECT_NAME).toBe("e");
  });

  it("handles Windows-style paths", () => {
    const defaults = getDynamicDefaults("C:\\Users\\user\\project");
    expect(defaults.PROJECT_NAME).toBe("project");
  });
});

// ---------------------------------------------------------------------------
// formatVariableName
// ---------------------------------------------------------------------------

describe("formatVariableName", () => {
  it("converts UPPER_SNAKE_CASE to Title Case", () => {
    expect(formatVariableName("PROJECT_NAME")).toBe("Project Name");
  });

  it("handles single word", () => {
    expect(formatVariableName("CWD")).toBe("Cwd");
  });

  it("handles multiple underscores", () => {
    expect(formatVariableName("MY_LONG_VARIABLE_NAME")).toBe(
      "My Long Variable Name"
    );
  });
});

// ---------------------------------------------------------------------------
// getVariablePlaceholder
// ---------------------------------------------------------------------------

describe("getVariablePlaceholder", () => {
  it("returns file placeholder for file type", () => {
    expect(getVariablePlaceholder("FILE", "file")).toBe("Select a file...");
  });

  it("returns path placeholder for path type", () => {
    expect(getVariablePlaceholder("DIR", "path")).toBe("/path/to/directory");
  });

  it("returns multiline placeholder for multiline type", () => {
    expect(getVariablePlaceholder("CONTENT", "multiline")).toContain(
      "multiple lines"
    );
  });

  it("returns formatted name for text type", () => {
    expect(getVariablePlaceholder("PROJECT_NAME", "text")).toBe(
      "Project Name"
    );
  });

  it("returns formatted name for select type", () => {
    expect(getVariablePlaceholder("CHOICE", "select")).toBe("Choice");
  });

  it("returns formatted name for unknown type", () => {
    expect(getVariablePlaceholder("MY_VAR", "custom")).toBe("My Var");
  });
});

describe("getPromptVariables", () => {
  it("discovers undeclared Markdown inputs once in content order", () => {
    const prompt = makePrompt("Review {{ TARGET }} with {{DETAILS}}; revisit {{TARGET}}.");
    expect(getPromptVariables(prompt)).toEqual([
      { name: "TARGET", label: "Target", type: "text" },
      { name: "DETAILS", label: "Details", type: "text" },
    ]);
    expect(prompt.variables).toBeUndefined();
  });

  it("preserves authored types, defaults, required flags and ordering", () => {
    const declared: PromptVariable[] = [
      { name: "STYLE", label: "Review style", type: "select", required: true, options: ["brief", "full"], default: "brief" },
      { name: "FILE", label: "Source file", type: "file", description: "Include the source" },
      { name: "STYLE", label: "Duplicate", type: "text" },
    ];
    const prompt = makePrompt("{{TARGET}} using {{STYLE}} with {{FILE}} and {{TARGET}}", declared);
    const original = JSON.stringify(prompt);
    const variables = getPromptVariables(prompt);
    expect(variables).toEqual([
      declared[0], declared[1], { name: "TARGET", label: "Target", type: "text" },
    ]);
    expect(JSON.stringify(prompt)).toBe(original);
    expect(variables).not.toBe(declared);
  });

  it("treats prototype property names as independent literal inputs", () => {
    const prompt = makePrompt("{{constructor}} / {{toString}} / {{__proto__}} / {{constructor}}");
    const variables = getPromptVariables(prompt);
    expect(variables.map((variable) => variable.name)).toEqual(["constructor", "toString", "__proto__"]);
    const values = Object.fromEntries([["constructor", "$&"], ["toString", "text"], ["__proto__", "prototype"]]);
    expect(renderPrompt({ ...prompt, variables }, values)).toBe("$& / text / prototype / $&");
  });

  it("keeps inferred fields optional for raw rendering and preserves authored validation", () => {
    const prompt = makePrompt("Review {{TARGET}} using {{STYLE}}", [
      { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
    ]);
    const prepared = { ...prompt, variables: getPromptVariables(prompt) };
    expect(validatePromptVariables(prepared, {})).toEqual({ missing: [], invalid: [] });
    expect(renderPrompt(prepared)).toBe("Review {{TARGET}} using brief");
    expect(validatePromptVariables(prepared, { STYLE: "invalid" }).invalid[0].name).toBe("STYLE");
  });
});

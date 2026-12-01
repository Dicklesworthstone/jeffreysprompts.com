import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import { resolveCliTemplate } from "../../src/lib/variables";
import { renderPrompt } from "@jeffreysprompts/core/template";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jfp-interactive-"));
});

const template: Prompt = {
  id: "terminal-template",
  title: "Terminal review",
  description: "Review a project using a configured prompt.",
  category: "workflow",
  tags: ["review"],
  author: "Test",
  version: "1.0.0",
  created: "2026-01-01",
  content: "Review {{TARGET}} for {{PROJECT_NAME}} using {{STYLE}}.\n{{FILE}}\n{{NOTES}}",
  variables: [
    { name: "TARGET", label: "Target", type: "text", required: true },
    { name: "PROJECT_NAME", label: "Project", type: "text", default: "authored-project" },
    { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
    { name: "FILE", label: "File", type: "file", required: true },
    { name: "NOTES", label: "Notes", type: "multiline" },
  ],
};

interface Scenario {
  actions: Array<string | { action: string; path: string; content: string }>;
  answers?: Record<string, string | string[] | { cancel: true }>;
  clipboard?: boolean;
}

interface Result {
  copies: string[];
  messages: string[];
  errors: string[];
  inputs: Array<{ message: string; default?: string }>;
  menus: string[][];
}


const runner = `
import { mock } from "bun:test";
import { writeFileSync } from "fs";

const scenario = JSON.parse(process.env.JFP_INTERACTIVE_SCENARIO);
const result = { copies: [], messages: [], errors: [], inputs: [], menus: [] };

function answer(options) {
  result.inputs.push({ message: options.message, default: options.default });
  const label = options.message.split(/[:(]/)[0].trim();
  const configured = scenario.answers?.[label];
  const value = Array.isArray(configured) ? configured.shift() : configured;
  if (value?.cancel) {
    const error = new Error("User force closed the prompt");
    error.name = "ExitPromptError";
    throw error;
  }
  return value === undefined ? (options.default ?? "") : value;
}

mock.module("@inquirer/prompts", () => ({
  input: async (options) => answer(options),
  editor: async (options) => answer(options),
  select: async (options) => {
    if (!options.choices.some((choice) => choice.value === "back")) return answer(options);
    result.menus.push(options.choices.map((choice) => choice.value).filter(Boolean));
    const next = scenario.actions.shift();
    if (!next) throw new Error("No scripted action remains");
    if (typeof next === "string") return next;
    writeFileSync(next.path, next.content);
    return next.action;
  },
  search: async (options) => {
    const choices = await options.source("");
    if (choices.length !== 1 || choices[0].value !== "terminal-template") {
      throw new Error("The interactive picker did not load the real test catalog");
    }
    return choices[0].value;
  },
  Separator: class {},
}));

mock.module(process.env.JFP_INTERACTIVE_CLIPBOARD, () => ({
  copyToClipboard: async (content) => {
    result.copies.push(content);
    return scenario.clipboard !== false;
  },
}));

console.log = (...args) => result.messages.push(args.join(" "));
console.error = (...args) => result.errors.push(args.join(" "));
process.chdir(process.env.JFP_INTERACTIVE_DIRECTORY);

const { interactiveCommand } = await import(process.env.JFP_INTERACTIVE_COMMAND);
await interactiveCommand({});
process.stdout.write(JSON.stringify(result));
`;

async function run(prompt: Prompt, scenario: Scenario, localMarkdown?: string): Promise<Result> {
  const configHome = join(directory, "config");
  const configDir = join(configHome, "jfp");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    registry: { autoRefresh: false }, updates: { autoCheck: false },
  }));
  writeFileSync(join(configDir, "registry.json"), JSON.stringify({
    prompts: localMarkdown === undefined ? [prompt] : [], bundles: [], workflows: [],
  }));
  if (localMarkdown !== undefined) {
    const localDir = join(configDir, "local");
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, prompt.id + ".md"), localMarkdown);
  }

  // UI answers and the OS clipboard are isolated in a child process. Registry
  // loading, variable/file handling, rendering, and Markdown writes are real.
  const child = Bun.spawn([process.execPath, "-e", runner], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      ...process.env,
      JFP_HOME: directory,
      XDG_CONFIG_HOME: configHome,
      JFP_TOKEN: "",
      NO_COLOR: "1",
      JFP_INTERACTIVE_DIRECTORY: directory,
      JFP_INTERACTIVE_SCENARIO: JSON.stringify(scenario),
      JFP_INTERACTIVE_COMMAND: join(import.meta.dir, "../../src/commands/interactive.ts"),
      JFP_INTERACTIVE_CLIPBOARD: join(import.meta.dir, "../../src/lib/clipboard.ts"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(stdout) as Result;
}

describe("interactive prompt compilation", () => {
  it("fills missing values once and uses identical content for preview, clipboard and export", async () => {
    const file = join(directory, "context.txt");
    writeFileSync(file, "File context.");
    const result = await run(template, {
      actions: ["copy", "view", "export-md", "exit"],
      answers: { Target: "Saturn", File: file, Notes: "" },
    });
    const expected = "Review Saturn for authored-project using brief.\nFile context.\n";
    expect(result.copies).toEqual([expected]);
    for (const line of expected.trim().split("\n")) {
      expect(result.messages.join("\n")).toContain(line);
    }
    expect(readFileSync(join(directory, template.id + ".md"), "utf8")).toContain(expected);
    expect(result.inputs.map((input) => input.message.split(/[:(]/)[0].trim()))
      .toEqual(["Target", "File", "Notes"]);
    expect(result.errors).toEqual([]);
  });

  it("retains editable file paths, selected values and multiline text across actions", async () => {
    const first = join(directory, "first.txt");
    const second = join(directory, "second.txt");
    writeFileSync(first, "First file.");
    writeFileSync(second, "Second file.");
    const result = await run(template, {
      actions: ["copy", "customize", "copy", { action: "copy", path: second, content: "Updated file." }, "exit"],
      answers: {
        Target: ["Saturn", "Mars"],
        Project: "custom-project",
        Style: "full",
        File: [first, second],
        Notes: ["", "First note\nSecond note"],
      },
    });
    expect(result.copies).toEqual([
      "Review Saturn for authored-project using brief.\nFirst file.\n",
      "Review Mars for custom-project using full.\nSecond file.\nFirst note\nSecond note",
      "Review Mars for custom-project using full.\nUpdated file.\nFirst note\nSecond note",
    ]);
    const fileInputs = result.inputs.filter((input) => input.message.startsWith("File"));
    expect(fileInputs[1].default).toBe(first);
    expect(result.errors).toEqual([]);
  });

  it("keeps invalid required and select values out of clipboard and export files", async () => {
    const file = join(directory, "context.txt");
    writeFileSync(file, "File context.");
    const result = await run(template, {
      actions: ["customize", "copy", "export-md", "exit"],
      answers: { Target: " ", Style: "unsupported", File: file, Notes: "" },
    });
    expect(result.copies).toEqual([]);
    expect(existsSync(join(directory, template.id + ".md"))).toBe(false);
    expect(result.errors.join("\n")).toContain("Enter a value for TARGET");
    expect(result.errors.join("\n")).toContain("choose one of brief, full");
  });

  it("allows repairing a missing default file without restarting the picker", async () => {
    const file = join(directory, "repaired.txt");
    writeFileSync(file, "Repaired context.");
    const prompt = {
      ...template,
      variables: template.variables!.map((variable) => variable.name === "FILE"
        ? { ...variable, default: join(directory, "missing.txt") } : variable),
    };
    const result = await run(prompt, {
      actions: ["copy", "customize", "copy", "exit"],
      answers: { Target: "Saturn", File: file, Notes: "" },
      clipboard: false,
    });
    expect(result.errors.join("\n")).toContain("File not found for variable FILE");
    expect(result.copies).toEqual(["Review Saturn for authored-project using brief.\nRepaired context.\n"]);
    expect(result.messages.join("\n")).toContain("Repaired context.");
  });

  it("exits cleanly when variable entry is cancelled", async () => {
    const result = await run(template, {
      actions: ["copy"],
      answers: { Target: { cancel: true } },
    });
    expect(result.copies).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.messages.join("\n")).toContain("Goodbye!");
    expect(existsSync(join(directory, template.id + ".md"))).toBe(false);
  });

  it("preserves plain prompts and exposes customization only for defined variables", async () => {
    const plain = { ...template, variables: undefined, content: "Use these literal prompt instructions.\n" };
    const result = await run(plain, { actions: ["copy", "view", "export-md", "exit"] });
    expect(result.copies).toEqual([plain.content]);
    expect(result.inputs).toEqual([]);
    expect(result.menus.every((menu) => !menu.includes("customize"))).toBe(true);
    expect(readFileSync(join(directory, plain.id + ".md"), "utf8")).toContain(plain.content);
  });

  it("allows clearing optional authored defaults, including a missing file path", async () => {
    const prompt: Prompt = {
      ...template,
      content: "Review {{PROJECT_NAME}}.\n{{FILE}}",
      variables: [
        { name: "PROJECT_NAME", label: "Project", type: "text", default: "authored-project" },
        { name: "FILE", label: "File", type: "file", default: join(directory, "missing.txt") },
      ],
    };
    const result = await run(prompt, {
      actions: ["copy", "customize", "copy", "export-md", "exit"],
      answers: { Project: "", File: "" },
    });
    expect(result.errors.join("\n")).toContain("File not found for variable FILE");
    expect(result.copies).toEqual(["Review .\n"]);
    expect(result.inputs.map((input) => input.message.split(/[:(]/)[0].trim())).toEqual(["Project", "File"]);
    expect(readFileSync(join(directory, template.id + ".md"), "utf8")).toContain("Review .\n");
  });


  it("infers editable fields in local Markdown and keeps literal input and dynamic defaults", async () => {
    const body = "Review {{TARGET}} in {{CWD}} for {{PROJECT_NAME}}.\nRepeat {{ TARGET }}.";
    const localMarkdown = "---\nid: terminal-template\ntitle: Scratchpad review\n---\n" + body;
    const literal = "Saturn $& ${value} `ticks` C:\\prompts";
    const result = await run(template, {
      actions: ["copy", "customize", "copy", "export-md", "exit"],
      answers: { Target: [literal, "Mars"] },
    }, localMarkdown);

    const ending = " in " + directory + " for " + basename(directory) + ".\nRepeat ";
    expect(result.copies).toEqual([
      "Review " + literal + ending + literal + ".",
      "Review Mars" + ending + "Mars.",
    ]);
    expect(result.inputs.map((input) => input.message.split(/[:(]/)[0].trim()))
      .toEqual(["Target", "Target", "Cwd", "Project Name"]);
    expect(result.inputs[1].default).toBe(literal);
    expect(result.menus.every((menu) => menu.includes("customize"))).toBe(true);
    expect(readFileSync(join(directory, template.id + ".md"), "utf8"))
      .toContain("Review Mars" + ending + "Mars.");
    expect(result.errors).toEqual([]);
  });


  it("fills inherited-property names inferred from a valid local Markdown prompt", async () => {
    const body = "Review {{constructor}} using {{toString}} and {{__proto__}}.";
    const result = await run(template, {
      actions: ["copy", "customize", "copy", "exit"],
      answers: {
        Constructor: ["factory", "builder"],
        Tostring: ["text printer", "formatter"],
        Proto: ["plain data", "literal object"],
      },
    }, body);

    expect(result.copies).toEqual([
      "Review factory using text printer and plain data.",
      "Review builder using formatter and literal object.",
    ]);
    expect(result.inputs.map((input) => input.message.split(/[:(]/)[0].trim()))
      .toEqual(["Constructor", "Tostring", "Proto", "Constructor", "Tostring", "Proto"]);
    expect(result.errors).toEqual([]);
  });

  it("treats editor maps as literal data while preserving CLI flag filtering and empty defaults", () => {
    // Helpers accept arbitrary variable strings. Lowercase option-like names
    // here deliberately bypass the stricter catalog schema.
    const prompt: Prompt = {
      ...template,
      content: "Render {{json}}, {{constructor}} and {{TEXT}}.",
      variables: [
        { name: "json", label: "Json", type: "text", required: true },
        { name: "constructor", label: "Constructor", type: "text", required: true },
        { name: "TEXT", label: "Text", type: "text", default: "authored" },
      ],
    };
    const edited = resolveCliTemplate(prompt, { json: "object data", constructor: "literal code", TEXT: "" });
    expect(renderPrompt(edited.prompt, edited.variables)).toBe("Render object data, literal code and .");

    const command = resolveCliTemplate(prompt, ["--json=ignored", "--constructor=literal", "--TEXT="]);
    expect(command.variables.json).toBeUndefined();
    expect(command.variables.constructor).toBe("literal");
    expect(command.variables.TEXT).toBe("authored");
  });
});

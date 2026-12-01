import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PromptListChangedNotificationSchema, ResourceListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { createPromptServer } from "../../src/commands/serve";
import { PromptSchema, type Prompt } from "@jeffreysprompts/core/prompts";

describe("MCP prompt compilation over stdio", () => {
  const client = new Client({ name: "jfp-protocol-test", version: "1.0.0" });

  beforeAll(async () => {
    const testDir = mkdtempSync(join(tmpdir(), "jfp-mcp-"));
    const configHome = join(testDir, "config");
    const configDir = join(configHome, "jfp");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false }, updates: { autoCheck: false }, localPrompts: { enabled: false },
    }));
    writeFileSync(join(configDir, "registry.json"), JSON.stringify({
      prompts: [{
        id: "mcp-template", title: "MCP template", description: "Protocol rendering fixture",
        category: "workflow", tags: ["mcp"], author: "Test", version: "1.0.0", created: "2026-01-01",
        content: "Review {{TARGET}} using {{STYLE}} style. {{FILE}}",
        variables: [
          { name: "TARGET", label: "Target", type: "text", required: true },
          { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
          { name: "FILE", label: "File contents", type: "file", default: "No file supplied." },
        ],
      }],
      bundles: [{
        id: "review-pack", title: "Review pack", description: "Use the review templates",
        author: "Test", version: "1.0.0", updatedAt: "2026-01-01", promptIds: ["mcp-template"],
        workflow: "Capture findings before revising.", whenToUse: ["Before a release"],
      }], workflows: [{
        id: "review-chain", title: "Review workflow", description: "Run two review passes",
        whenToUse: ["When a second review is needed"],
        steps: [
          { id: "review", promptId: "mcp-template", note: "Collect the findings" },
          { id: "revisit", promptId: "mcp-template", note: "Revisit the first pass" },
        ],
      }], version: "test",
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [new URL("../../../../jfp.ts", import.meta.url).pathname, "serve"],
      env: {
        ...env, JFP_HOME: testDir, XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: join(testDir, "data"), JFP_TOKEN: "", NO_COLOR: "1",
      },
      stderr: "pipe",
    }));
  });

  afterAll(async () => {
    await client.close();
  });

  function errorPayload(result: { content: unknown; isError?: boolean }) {
    expect(result.isError).toBe(true);
    return JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
  }

  it("discovers and renders registry templates through the native MCP prompt picker", async () => {
    expect(client.getServerCapabilities()?.prompts).toBeDefined();
    const { prompts } = await client.listPrompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      name: "mcp-template", title: "MCP template",
      arguments: [
        { name: "TARGET", required: true },
        { name: "STYLE", required: false },
        { name: "FILE", required: false },
      ],
    });
    const rendered = await client.getPrompt({ name: "mcp-template", arguments: { TARGET: "Atlas" } });
    expect(rendered.messages).toEqual([{
      role: "user", content: { type: "text", text: "Review Atlas using brief style. No file supplied." },
    }]);
    await expect(client.getPrompt({ name: "mcp-template" })).rejects.toThrow("Missing required variables");
    await expect(client.getPrompt({
      name: "mcp-template", arguments: { TARGET: "Atlas", STYLE: "missing" },
    })).rejects.toThrow("choose one of");
    await expect(client.getPrompt({ name: "unknown" })).rejects.toThrow("Unknown prompt");
  });

  it("discovers the same registry through resources and filtered search", async () => {
    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toEqual(["prompt://mcp-template", "workflow://review-chain", "bundle://review-pack"]);
    const found = await client.callTool({ name: "search_prompts", arguments: { tags: ["mcp"] } });
    const payload = JSON.parse((found.content as Array<{ text: string }>)[0].text);
    expect(payload.results[0].id).toBe("mcp-template");
  });

  it("discovers and reads complete curated bundle documents over stdio", async () => {
    const uri = "bundle://review-pack";
    expect((await client.listResources()).resources.find((item) => item.uri === uri)).toMatchObject({
      name: "Review pack", description: "Use the review templates", mimeType: "text/markdown",
    });
    const { contents } = await client.readResource({ uri });
    const markdown = (contents[0] as { text: string }).text;
    expect(markdown).toStartWith("# Review pack");
    expect(markdown).toContain("Capture findings before revising.");
    expect(markdown).toContain("Before a release");
    expect(markdown).toContain("Review {{TARGET}} using {{STYLE}} style. {{FILE}}");
    await expect(client.readResource({ uri: "bundle://unknown" })).rejects.toThrow("Bundle not found");
  });

  it("serves complete ordered workflow resources through stdio, including repeated steps", async () => {
    const { contents } = await client.readResource({ uri: "workflow://review-chain" });
    expect(contents[0]).toMatchObject({ uri: "workflow://review-chain", mimeType: "text/markdown" });
    const markdown = (contents[0] as { text: string }).text;
    expect(markdown).toContain("When a second review is needed");
    const steps = markdown.split("### Step ");
    expect(steps).toHaveLength(3);
    expect(steps[1]).toStartWith("1: MCP template");
    expect(steps[1]).toContain("Collect the findings");
    expect(steps[2]).toStartWith("2: MCP template");
    expect(steps[2]).toContain("Revisit the first pass");
    for (const step of steps.slice(1)) expect(step).toContain("Review {{TARGET}} using {{STYLE}} style. {{FILE}}");
    await expect(client.readResource({ uri: "workflow://unknown" })).rejects.toThrow("Workflow not found");
  });


  it("discovers workflow step IDs and inputs, then compiles the advertised resource", async () => {
    const resource = (await client.listResources()).resources.find((item) => item.uri.startsWith("workflow://"));
    expect(resource).toBeDefined();
    const { contents } = await client.readResource({ uri: resource!.uri });
    const markdown = (contents[0] as { text: string }).text;
    const sections = markdown.split("### Step ").slice(1);
    const stepIds = sections.map((section) => {
      const match = section.match(/\*\*Step ID:\*\* `([^`\n]+)`/);
      expect(match).not.toBeNull();
      return JSON.parse(match![1]) as string;
    });
    expect(stepIds).toHaveLength(2);
    expect(new Set(stepIds).size).toBe(2);
    for (const [index, id] of stepIds.entries()) {
      expect(sections[index]).toContain("`steps[" + JSON.stringify(id) + "].variables`");
      expect(sections[index]).toContain("Review {{TARGET}} using {{STYLE}} style. {{FILE}}");
    }

    const field = (type: string) => {
      const line = sections[0].split("\n").find((line) => line.startsWith("- `") && line.includes(` (${type},`));
      expect(line).toBeDefined();
      return { name: line!.match(/^- `([^`]+)`/)![1], line: line! };
    };
    const target = field("text");
    const style = field("select");
    const file = field("file");
    expect(target.line).toContain("(text, required)");
    const choices = [...style.line.split("; choices: ")[1].matchAll(/`("(?:[^"\\]|\\.)*")`/g)]
      .map((match) => JSON.parse(match[1]) as string);
    const defaultStyle = JSON.parse(style.line.match(/; default: `("(?:[^"\\]|\\.)*")`/)![1]) as string;
    expect(choices).toContain(defaultStyle);
    expect(choices).toHaveLength(2);
    expect(markdown).toContain("browser and MCP callers supply literal file contents");
    const workflowId = decodeURIComponent(resource!.uri.slice("workflow://".length));
    const literalTarget = "$& {{" + style.name + "}}";
    const literalFile = "/literal/file-content";
    const context = "Earlier findings for {{" + target.name + "}}.";
    const result = await client.callTool({ name: "render_workflow", arguments: {
      id: workflowId,
      variables: { [target.name]: literalTarget, [file.name]: literalFile },
      steps: { [stepIds[1]]: { variables: { [target.name]: "Second pass", [style.name]: choices[1], [file.name]: "" }, context } },
    } });
    expect(result.isError).not.toBe(true);
    const output = result.structuredContent as { rendered: string; steps: Array<{ id: string; prompt: Prompt }> };
    expect(output.steps.map((step) => step.id)).toEqual(stepIds);
    expect(output.steps[0].prompt.content).toBe(`Review ${literalTarget} using ${defaultStyle} style. ${literalFile}`);
    expect(output.steps[1].prompt.content).toBe(`Review Second pass using ${choices[1]} style. \n\n---\n\n**Context:**\n${context}`);
    expect(output.steps[1].prompt.content).not.toContain("No file supplied.");
    expect((result.content as Array<{ text: string }>)[0].text).toBe(output.rendered);

    const missing = errorPayload(await client.callTool({ name: "render_workflow", arguments: {
      id: workflowId, variables: { [target.name]: "Shared target" },
      steps: { [stepIds[1]]: { variables: { [target.name]: "" } } },
    } }));
    expect(missing.issues).toEqual([expect.objectContaining({ stepId: stepIds[1], code: "invalid_variables", missing: [target.name] })]);
    const invalid = errorPayload(await client.callTool({ name: "render_workflow", arguments: {
      id: workflowId, variables: { [target.name]: "Shared target" },
      steps: { [stepIds[1]]: { variables: { [style.name]: "not-an-advertised-choice" } } },
    } }));
    expect(invalid.issues).toEqual([expect.objectContaining({ stepId: stepIds[1], code: "invalid_variables" })]);
  });

  it("compiles repeated workflow prompts with independent values and literal step context", async () => {
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("render_workflow");
    const result = await client.callTool({ name: "render_workflow", arguments: {
      id: "review-chain",
      variables: { TARGET: "Atlas", FILE: "/literal/file-content" },
      steps: { revisit: { variables: { TARGET: "Saturn", STYLE: "full" }, context: "Earlier findings for {{TARGET}}." } },
    } });
    expect(result.isError).not.toBe(true);
    const output = result.structuredContent as { id: string; rendered: string; steps: Array<{ id: string; prompt: Prompt }> };
    expect(output.id).toBe("review-chain");
    expect(output.steps.map((step) => step.id)).toEqual(["review", "revisit"]);
    expect(output.steps[0].prompt.content).toBe("Review Atlas using brief style. /literal/file-content");
    expect(output.steps[1].prompt.content).toContain("Review Saturn using full style. /literal/file-content");
    expect(output.steps[1].prompt.content).toContain("Earlier findings for {{TARGET}}.");
    const sections = output.rendered.split("### Step ");
    expect(sections[1]).toContain("Review Atlas");
    expect(sections[1]).not.toContain("Review Saturn");
    expect(sections[2]).toContain("Review Saturn");
    expect(sections[2]).toContain("Revisit the first pass");
    expect((result.content as Array<{ text: string }>)[0].text).toBe(output.rendered);
    const raw = await client.readResource({ uri: "workflow://review-chain" });
    expect((raw.contents[0] as { text: string }).text).toContain("Review {{TARGET}} using {{STYLE}} style. {{FILE}}");
  });

  it("reports every failed workflow step and rejects unknown overrides before returning content", async () => {
    const missing = errorPayload(await client.callTool({ name: "render_workflow", arguments: { id: "review-chain" } }));
    expect(missing.error).toBe("workflow_compilation_failed");
    expect(missing.issues.map((issue: { stepId: string; missing: string[] }) => [issue.stepId, issue.missing]))
      .toEqual([["review", ["TARGET"]], ["revisit", ["TARGET"]]]);
    const invalid = errorPayload(await client.callTool({ name: "render_workflow", arguments: {
      id: "review-chain", variables: { TARGET: "Atlas" }, steps: { revisit: { variables: { STYLE: "unknown" } } },
    } }));
    expect(invalid.issues).toEqual([expect.objectContaining({ stepId: "revisit", code: "invalid_variables" })]);
    const unknownStep = errorPayload(await client.callTool({ name: "render_workflow", arguments: {
      id: "review-chain", steps: { unknown: { context: "Findings" } },
    } }));
    expect(unknownStep.issues[0]).toMatchObject({ stepId: "unknown", code: "unknown_step" });
    const unknown = errorPayload(await client.callTool({ name: "render_workflow", arguments: { id: "unknown" } }));
    expect(unknown.error).toBe("not_found");
  });

  it("validates workflow input shapes and bounds literal context", async () => {
    for (const args of [
      { id: "review-chain", variables: { TARGET: 7 } },
      { id: "review-chain", steps: { review: { context: false } } },
      { id: "review-chain", steps: { review: { unsupported: true } } },
    ]) {
      expect(errorPayload(await client.callTool({ name: "render_workflow", arguments: args })).error)
        .toBe("invalid_arguments");
    }
    const tooLarge = errorPayload(await client.callTool({ name: "render_workflow", arguments: {
      id: "review-chain", variables: { TARGET: "Atlas" }, steps: { review: { context: "x".repeat(200 * 1024 + 1) } },
    } }));
    expect(tooLarge.error).toBe("workflow_compilation_failed");
    expect(tooLarge.issues[0].code).toBe("inputs_too_large");
  });

  it("returns an actionable tool error instead of an unresolved required placeholder", async () => {
    const result = await client.callTool({ name: "render_prompt", arguments: { id: "mcp-template" } });
    expect(errorPayload(result)).toMatchObject({ error: "missing_variables", missing: ["TARGET"] });
  });

  it("applies authored defaults and treats supplied file variables as content", async () => {
    const result = await client.callTool({ name: "render_prompt", arguments: {
      id: "mcp-template", variables: { TARGET: "Saturn", STYLE: "", FILE: "Inline file contents." },
    } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      id: "mcp-template", rendered: "Review Saturn using brief style. Inline file contents.",
    });
    expect((result.content as Array<{ text: string }>)[0].text).toBe(result.structuredContent?.rendered as string);
  });

  it("rejects malformed protocol arguments and invalid select values", async () => {
    for (const args of [
      { id: 7 },
      { id: "mcp-template", variables: { TARGET: { text: "Saturn" } } },
      { id: "mcp-template", variables: ["Saturn"] },
      { id: "mcp-template", context: false },
    ]) {
      const result = await client.callTool({ name: "render_prompt", arguments: args });
      expect(errorPayload(result).error).toBe("invalid_arguments");
    }
    const invalid = await client.callTool({ name: "render_prompt", arguments: {
      id: "mcp-template", variables: { TARGET: "Saturn", STYLE: "invalid" },
    } });
    expect(errorPayload(invalid).error).toBe("invalid_variables");
    const search = await client.callTool({ name: "search_prompts", arguments: { limit: 1.5 } });
    expect(errorPayload(search).error).toBe("invalid_arguments");
  });

  it("caps context by UTF-8 bytes and reports clipping without corrupting text", async () => {
    const result = await client.callTool({ name: "render_prompt", arguments: {
      id: "mcp-template", variables: { TARGET: "Saturn" }, context: "a" + "🚀".repeat(52_000),
    } });
    const payload = result.structuredContent as { rendered: string; context: { bytes: number; truncated: boolean } };
    expect(payload.context).toEqual({ bytes: 204797, truncated: true });
    expect(payload.rendered).not.toContain("�");
    expect(payload.rendered).toEndWith("[Context truncated to 204800 bytes]");
  });
});

describe("live MCP catalog", () => {
  const clients: Client[] = [];
  const prompt: Prompt = {
    id: "live-base", title: "Base catalog prompt", description: "Original catalog record",
    content: "Original catalog prompt body", category: "workflow", tags: ["original"], author: "Test",
    version: "1.0.0", created: "2026-01-01",
  };

  async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!await predicate()) {
      if (Date.now() >= deadline) throw new Error("MCP catalog did not update");
      await Bun.sleep(10);
    }
  }

  async function start(registrySettings: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
    const testDir = mkdtempSync(join(tmpdir(), "jfp-mcp-live-"));
    const configHome = join(testDir, "config");
    const configDir = join(configHome, "jfp");
    const localDir = join(configDir, "local");
    mkdirSync(localDir, { recursive: true });
    const cachePath = join(configDir, "registry.json");
    const writeCache = (prompts: Prompt[], workflows: Workflow[] = [], bundles: Bundle[] = []) => writeFileSync(cachePath, JSON.stringify({
      prompts: prompts.map((item) => PromptSchema.parse(item)), bundles, workflows, version: "live-test",
    }));
    const setRegistry = (settings: Record<string, unknown>) => writeFileSync(join(configDir, "config.json"), JSON.stringify({
      registry: { autoRefresh: false, ...settings }, updates: { autoCheck: false },
    }));
    setRegistry(registrySettings);
    writeCache([prompt]);

    const server = await createPromptServer({
      env: { ...process.env, JFP_HOME: testDir, XDG_CONFIG_HOME: configHome, ...env },
      reloadIntervalMs: 10,
    });
    const client = new Client({ name: "live-catalog-test", version: "1.0.0" });
    clients.push(client);
    const changed = { prompts: 0, resources: 0 };
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => { changed.prompts++; });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { changed.resources++; });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, server, cachePath, configDir, localDir, writeCache, setRegistry, changed };
  }

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  it("reloads local additions, edits and removals across prompts, resources, rendering and search", async () => {
    const { client, localDir, changed } = await start();
    expect(client.getServerCapabilities()?.prompts?.listChanged).toBe(true);
    expect(client.getServerCapabilities()?.resources?.listChanged).toBe(true);
    const localPath = join(localDir, "local.json");
    writeFileSync(localPath, JSON.stringify({
      ...prompt, id: "local-template", title: "Nebula review", content: "Nebula review for {{TARGET}}",
      variables: [{ name: "TARGET", type: "text", label: "Target", required: true }],
    }));
    await waitFor(() => changed.prompts === 1 && changed.resources === 1);
    expect((await client.listPrompts()).prompts.map((item) => item.name)).toEqual(["live-base", "local-template"]);
    expect((await client.listResources()).resources.map((item) => item.uri)).toContain("prompt://local-template");
    expect((await client.getPrompt({ name: "local-template", arguments: { TARGET: "Atlas" } })).messages[0].content)
      .toEqual({ type: "text", text: "Nebula review for Atlas" });
    const found = await client.callTool({ name: "search_prompts", arguments: { query: "Nebula" } });
    expect(JSON.parse((found.content as Array<{ text: string }>)[0].text).results[0].id).toBe("local-template");

    writeFileSync(localPath, JSON.stringify({ ...prompt, id: "local-template", content: "Updated local prompt body" }));
    await waitFor(() => changed.prompts === 2);
    expect((await client.readResource({ uri: "prompt://local-template" })).contents[0]).toMatchObject({ text: "Updated local prompt body" });
    expect((await client.callTool({ name: "render_prompt", arguments: { id: "local-template" } })).structuredContent)
      .toEqual({ id: "local-template", rendered: "Updated local prompt body" });

    renameSync(localPath, join(localDir, "local.disabled"));
    await waitFor(() => changed.prompts === 3);
    expect((await client.listPrompts()).prompts.map((item) => item.name)).toEqual(["live-base"]);
    await expect(client.getPrompt({ name: "local-template" })).rejects.toThrow("Unknown prompt");
  });


  it("discovers scratchpad inputs and renders them consistently through prompts and tools", async () => {
    const { client, localDir, changed } = await start();
    const content = "Review {{TARGET}} with {{constructor}} / {{toString}} / {{__proto__}}; then {{TARGET}}.";
    writeFileSync(join(localDir, "scratchpad.md"), content);
    await waitFor(() => changed.prompts === 1);
    const entry = (await client.listPrompts()).prompts.find((item) => item.name === "scratchpad");
    expect(entry?.arguments?.map(({ name, required }) => ({ name, required }))).toEqual([
      { name: "TARGET", required: false }, { name: "constructor", required: false },
      { name: "toString", required: false },
    ]);
    expect((await client.getPrompt({ name: "scratchpad" })).messages[0].content)
      .toEqual({ type: "text", text: content });
    const values = Object.fromEntries([
      ["TARGET", "$&=00042"], ["constructor", "ctor"], ["toString", "string"], ["__proto__", "ignored-by-sdk"],
    ]);
    const expected = "Review $&=00042 with ctor / string / {{__proto__}}; then $&=00042.";
    expect((await client.getPrompt({ name: "scratchpad", arguments: values })).messages[0].content)
      .toEqual({ type: "text", text: expected });
    const rendered = await client.callTool({ name: "render_prompt", arguments: { id: "scratchpad", variables: values } });
    expect(rendered.isError).not.toBe(true);
    expect(rendered.structuredContent).toEqual({ id: "scratchpad", rendered: expected });
    expect((await client.readResource({ uri: "prompt://scratchpad" })).contents[0]).toMatchObject({ text: content });
  });


  it("preserves own workflow step and variable keys through the actual MCP tool parser", async () => {
    const { client, writeCache, changed } = await start();
    const template = { ...prompt, id: "prototype-template", content: "Review {{TARGET}} with {{__proto__}}." };
    const workflow: Workflow = {
      id: "prototype-chain", title: "Literal workflow keys", description: "Use every literal step key", whenToUse: [],
      steps: [{ id: "__proto__", promptId: template.id, note: "Preserve the step identity" }],
    };
    writeCache([template], [workflow]);
    await waitFor(() => changed.prompts === 1 && changed.resources === 1);
    const variables = Object.fromEntries([["TARGET", "Shared"], ["__proto__", "shared-value"]]);
    const steps = Object.fromEntries([["__proto__", {
      variables: Object.fromEntries([["TARGET", "Specific"], ["__proto__", "$&=00042"]]),
    }]]);
    const result = await client.callTool({ name: "render_workflow", arguments: { id: workflow.id, variables, steps } });
    expect(result.isError).not.toBe(true);
    const output = result.structuredContent as { rendered: string; steps: Array<{ id: string; prompt: Prompt }> };
    expect(output.steps[0].id).toBe("__proto__");
    expect(output.steps[0].prompt.content).toBe("Review Specific with $&=00042.");
    expect(output.rendered).toContain("Review Specific with $&=00042.");

    const invalid = await client.callTool({ name: "render_workflow", arguments: {
      id: workflow.id, steps: Object.fromEntries([["__proto__", { variables: { TARGET: 7 } }]]),
    } });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse((invalid.content as Array<{ text: string }>)[0].text).error).toBe("invalid_arguments");
  });

  it("updates workflow discovery and handoffs independently and withdraws incomplete chains", async () => {
    const { client, writeCache, changed } = await start();
    const step = { id: "first", promptId: prompt.id, note: "Collect evidence" };
    const workflow: Workflow = {
      id: "team review", title: "Review chain", description: "Review in sequence", whenToUse: [], steps: [step],
    };
    const uri = "workflow://team%20review";
    writeCache([prompt], [workflow]);
    await waitFor(() => changed.resources === 1);
    expect((await client.listResources()).resources.map((r) => r.uri)).toContain(uri);
    expect(changed.prompts).toBe(0);

    writeCache([prompt], [{ ...workflow, steps: [{ ...step, note: "Summarize evidence" }] }]);
    await waitFor(() => changed.resources === 2);
    expect((await client.readResource({ uri })).contents[0]).toMatchObject({
      text: expect.stringContaining("Summarize evidence"),
    });
    writeCache([prompt], [{ ...workflow, steps: [{ ...step, promptId: "unavailable" }] }]);
    await waitFor(() => changed.resources === 3);
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(["prompt://live-base"]);
    await expect(client.readResource({ uri })).rejects.toThrow("Workflow contains unavailable prompts: unavailable");
    expect(changed.prompts).toBe(0);
  });

  it("updates a bundle when its order or local members change and withdraws incomplete bundles", async () => {
    const { client, changed, writeCache, localDir } = await start();
    const second = { ...prompt, id: "second", title: "Second member", content: "The second member body" };
    const bundle: Bundle = {
      id: "ordered review", title: "Ordered review", description: "Two passes", author: "Test",
      version: "1.0.0", updatedAt: "2026-01-01", promptIds: [second.id, prompt.id],
    };
    const uri = "bundle://ordered%20review";
    const read = async () => (await client.readResource({ uri })).contents[0] as { text: string };
    writeCache([prompt, second], [], [bundle]);
    await waitFor(() => changed.resources === 1);
    expect((await client.listResources()).resources.map((item) => item.uri)).toContain(uri);
    let markdown = (await read()).text;
    expect(markdown.indexOf(second.content)).toBeLessThan(markdown.indexOf(prompt.content));

    writeCache([prompt, second], [], [{ ...bundle, promptIds: [prompt.id, second.id] }]);
    await waitFor(() => changed.resources === 2);
    markdown = (await read()).text;
    expect(markdown.indexOf(prompt.content)).toBeLessThan(markdown.indexOf(second.content));
    expect(changed.prompts).toBe(1);

    writeCache([prompt], [], [bundle]);
    await waitFor(() => changed.resources === 3);
    expect((await client.listResources()).resources.map((item) => item.uri)).not.toContain(uri);
    await expect(read()).rejects.toMatchObject({ data: { code: "incomplete_bundle", missing: ["second"] } });
    writeFileSync(join(localDir, "restored.json"), JSON.stringify({ ...second, content: "Use the local revision" }));
    await waitFor(() => changed.resources === 4);
    expect((await read()).text).toContain("Use the local revision");
  });

  it("publishes complete cache replacements, including an empty catalog, without duplicate notifications", async () => {
    const { client, writeCache, changed } = await start();
    const replacement = { ...prompt, id: "replacement", title: "Replacement", content: "Current replacement prompt version" };
    writeCache([replacement]);
    await waitFor(() => changed.prompts === 1);
    expect((await client.listPrompts()).prompts.map((item) => item.name)).toEqual(["replacement"]);
    await expect(client.readResource({ uri: "prompt://live-base" })).rejects.toThrow("Prompt not found");
    writeCache([replacement]);
    await Bun.sleep(60);
    expect(changed).toEqual({ prompts: 1, resources: 1 });
    writeCache([]);
    await waitFor(() => changed.prompts === 2);
    expect((await client.listPrompts()).prompts).toEqual([]);
    expect((await client.listResources()).resources).toEqual([]);
    const found = await client.callTool({ name: "search_prompts", arguments: {} });
    expect(JSON.parse((found.content as Array<{ text: string }>)[0].text).results).toEqual([]);
  });

  it("keeps its serving snapshot through malformed cache and local-file writes, then recovers", async () => {
    const { client, cachePath, localDir, writeCache, changed } = await start();
    writeFileSync(cachePath, '{"prompts":');
    await Bun.sleep(60);
    expect(changed.prompts).toBe(0);
    expect((await client.readResource({ uri: "prompt://live-base" })).contents[0]).toMatchObject({ text: "Original catalog prompt body" });
    writeCache([{ ...prompt, content: "Recovered catalog prompt body" }]);
    await waitFor(() => changed.prompts === 1);
    writeFileSync(join(localDir, "draft.json"), '{"id":"unfinished"');
    writeCache([{ ...prompt, content: "Next complete snapshot" }]);
    await Bun.sleep(60);
    expect(changed.prompts).toBe(1);
    expect((await client.readResource({ uri: "prompt://live-base" })).contents[0]).toMatchObject({ text: "Recovered catalog prompt body" });
    writeFileSync(join(localDir, "draft.json"), JSON.stringify({ ...prompt, id: "finished" }));
    await waitFor(() => changed.prompts === 2);
    expect((await client.readResource({ uri: "prompt://live-base" })).contents[0]).toMatchObject({ text: "Next complete snapshot" });
    expect((await client.listPrompts()).prompts.map((item) => item.name)).toContain("finished");
  });

  it("honors disabled network refresh and refreshes stale feeds without fetching per MCP request", async () => {
    let requests = 0;
    const feed = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => {
        requests++;
        return Response.json({ prompts: [{ ...prompt, id: "from-feed" }], version: "new" });
      },
    });
    try {
      const settings = { remote: feed.url.toString(), cacheTtl: 0 };
      const { client, setRegistry } = await start(settings);
      await Bun.sleep(60);
      expect(requests).toBe(0);
      setRegistry({ ...settings, autoRefresh: true });
      await waitFor(async () => (await client.listPrompts()).prompts[0]?.name === "from-feed");
      await Promise.all(Array.from({ length: 20 }, () => client.listResources()));
      await Bun.sleep(60);
      expect(requests).toBe(1);
    } finally {
      await feed.stop(true);
    }
  });

  it("moves a running server to a newly configured feed despite a fresh cache and identical ETags", async () => {
    const requests: string[] = [];
    const feed = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        const id = new URL(req.url).pathname.slice(1);
        requests.push(id);
        if (req.headers.has("if-none-match")) return new Response(null, { status: 304 });
        return Response.json({ prompts: [{ ...prompt, id }], version: id }, { headers: { ETag: "release" } });
      },
    });
    try {
      const settings = { autoRefresh: true, cacheTtl: 3600 };
      const { client, setRegistry } = await start({ ...settings, remote: new URL("/first", feed.url).href });
      await waitFor(async () => (await client.listPrompts()).prompts[0]?.name === "first");
      setRegistry({ ...settings, remote: new URL("/second", feed.url).href });
      await waitFor(async () => (await client.listPrompts()).prompts[0]?.name === "second");
      expect(requests).toEqual(["first", "second"]);
    } finally {
      await feed.stop(true);
    }
  });

  it("cancels an in-flight refresh on disconnect and never writes its late response", async () => {
    let requests = 0;
    let finish: ((response: Response) => void) | undefined;
    const feed = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => {
        requests++;
        return new Promise<Response>((resolve) => { finish = resolve; });
      },
    });
    try {
      const { client, cachePath } = await start({ remote: feed.url.toString(), autoRefresh: true, cacheTtl: 0 });
      await waitFor(() => requests === 1);
      await client.close();
      finish?.(Response.json({ prompts: [{ ...prompt, id: "too-late" }], version: "late" }));
      await Bun.sleep(60);
      expect(JSON.parse(readFileSync(cachePath, "utf8")).prompts[0].id).toBe("live-base");
      expect(requests).toBe(1);
    } finally {
      finish?.(new Response(null, { status: 503 }));
      await feed.stop(true);
    }
  });

  it.each(["partial", "duplicate", "count-mismatch", "empty-mismatch", "filtered"])("rejects %s remote catalogs without overwriting the serving cache", async (kind) => {
    let requests = 0;
    const candidate = { ...prompt, id: "candidate" };
    const feed = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => {
        requests++;
        return Response.json({
          prompts: kind === "partial" ? [candidate, { id: "invalid" }]
            : kind === "duplicate" ? [candidate, candidate]
            : kind === "empty-mismatch" ? [] : [candidate],
          meta: kind === "count-mismatch" || kind === "empty-mismatch" ? { promptCount: 2 }
            : kind === "filtered" ? { promptCount: 1, totalPromptCount: 2 } : undefined,
          version: "bad",
        });
      },
    });
    try {
      const { client, cachePath, changed } = await start({ remote: feed.url.toString(), autoRefresh: true, cacheTtl: 0 });
      await waitFor(() => requests === 1);
      await Bun.sleep(60);
      expect((await client.listPrompts()).prompts.map((item) => item.name)).toEqual(["live-base"]);
      expect(JSON.parse(readFileSync(cachePath, "utf8")).prompts[0].id).toBe("live-base");
      expect(changed.prompts).toBe(0);
    } finally {
      await feed.stop(true);
    }
  });

  it("rejects cached snapshots whose declared counts disagree with valid records", async () => {
    const { client, cachePath, writeCache, changed } = await start();
    for (const records of [[{ ...prompt, id: "subset" }], []]) {
      writeFileSync(cachePath, JSON.stringify({ prompts: records, meta: { promptCount: 2 } }));
      await Bun.sleep(60);
      expect((await client.listPrompts()).prompts.map((item) => item.name)).toEqual(["live-base"]);
      expect(changed.prompts).toBe(0);
    }
    writeCache([{ ...prompt, content: "Complete catalog restored" }]);
    await waitFor(() => changed.prompts === 1);
  });

  it("does not re-enable network access while configuration is malformed", async () => {
    let requests = 0;
    const feed = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => {
        requests++;
        return Response.json({ prompts: [{ ...prompt, id: "unexpected" }] });
      },
    });
    try {
      // This override makes even a mistaken default-config fetch observable.
      const { client, configDir, setRegistry, changed, writeCache } = await start(
        { autoRefresh: false }, { JFP_REGISTRY_URL: feed.url.toString() }
      );
      for (const invalid of ['{"registry":', '{"registry":{"autoRefresh":"invalid"}}']) {
        writeFileSync(join(configDir, "config.json"), invalid);
        await Bun.sleep(60);
        expect(requests).toBe(0);
        expect(changed.prompts).toBe(0);
        expect((await client.listPrompts()).prompts.map((item) => item.name)).toEqual(["live-base"]);
      }
      setRegistry({ autoRefresh: false });
      writeCache([{ ...prompt, content: "Configuration recovered" }]);
      await waitFor(() => changed.prompts === 1);
      expect(requests).toBe(0);
    } finally {
      await feed.stop(true);
    }
  });
});

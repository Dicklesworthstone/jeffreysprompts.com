import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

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
      bundles: [], workflows: [], version: "test",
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
    expect(resources.resources.map((resource) => resource.uri)).toEqual(["prompt://mcp-template"]);
    const found = await client.callTool({ name: "search_prompts", arguments: { tags: ["mcp"] } });
    const payload = JSON.parse((found.content as Array<{ text: string }>)[0].text);
    expect(payload.results[0].id).toBe("mcp-template");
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

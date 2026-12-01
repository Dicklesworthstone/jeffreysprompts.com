/**
 * jfp serve - MCP server mode
 *
 * Exposes JeffreysPrompts via Model Context Protocol (MCP) for agent-native access.
 *
 * Native prompts:
 *   prompts/list and prompts/get - Discover templates and fill their arguments in an MCP client
 *
 * Resources:
 *   prompt://<id> - Returns the prompt template content
 *   bundle://<id> - Returns a curated collection with its instructions and complete prompt bodies
 *   workflow://<id> - Returns an ordered Markdown chain with full prompt bodies and handoff notes
 *
 * Tools:
 *   search_prompts - Search prompts by query, category, tags
 *   render_prompt - Render a prompt with variables and context
 *   render_workflow - Compile ordered steps with shared and per-step inputs
 *
 * Usage:
 *   jfp serve              # Start MCP server on stdio
 *   jfp serve --help       # Show Claude Desktop config snippet
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  McpError,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { searchPrompts, buildScorerIndex } from "@jeffreysprompts/core/search";
import { generateWorkflowMarkdown, generateBundleMarkdown } from "@jeffreysprompts/core/export/markdown";
import { resolveBundleMembers, BundleResolutionError } from "./bundles";
import { validateWorkflow, WorkflowResolutionError } from "./workflows";
import {
  compileWorkflow, getPromptVariables, parseWorkflowInputs, renderPrompt,
  validatePromptVariables, WorkflowInputError,
} from "@jeffreysprompts/core/template";
import { loadRegistry, refreshRegistry, type LoadedRegistry } from "../lib/registry-loader";
import { loadConfig } from "../lib/config";
import { type Prompt } from "@jeffreysprompts/core/prompts";
import { truncateUtf8 } from "../lib/variables";
import { version } from "../../package.json";
import { z } from "zod";
import chalk from "chalk";

const SearchInput = z.object({
  query: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

const RenderInput = z.object({
  id: z.string().min(1),
  variables: z.record(z.string(), z.string()).optional(),
  context: z.string().optional(),
}).strict();

const RenderWorkflowInput = z.object({
  id: z.string().min(1),
  // The shared parser owns these maps: z.record would silently drop a valid
  // step ID or variable named __proto__ before the workflow compiler saw it.
  variables: z.unknown().optional(),
  steps: z.unknown().optional(),
}).strict();

const MAX_CONTEXT_BYTES = 204800;
const MIN_REMOTE_REFRESH_MS = 30_000;

function toolError(code: string, message: string, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: code, message, ...details }) }],
    isError: true,
  };
}

interface ServeOptions {
  config?: boolean;
}

/**
 * Print Claude Desktop configuration snippet
 */
function printConfigSnippet(): void {
  const config = {
    mcpServers: {
      jeffreysprompts: {
        command: "jfp",
        args: ["serve"],
      },
    },
  };

  console.log(chalk.bold.cyan("\nClaude Desktop Configuration\n"));
  console.log(chalk.dim("Add this to your Claude Desktop config:"));
  console.log(chalk.dim("~/.config/claude/claude_desktop_config.json (Linux)"));
  console.log(chalk.dim("~/Library/Application Support/Claude/claude_desktop_config.json (macOS)\n"));
  console.log(JSON.stringify(config, null, 2));
  console.log();
  console.log(chalk.dim("After adding, restart Claude Desktop to load the MCP server."));
  console.log();
}

function compileCatalog(prompts: Prompt[]) {
  return {
    prompts,
    promptsMap: new Map(prompts.map((prompt) => [prompt.id, prompt])),
    searchIndex: buildScorerIndex(prompts),
    fingerprint: JSON.stringify(prompts),
  };
}

function compileCollectionResources(registry: LoadedRegistry, byId: ReadonlyMap<string, Prompt>) {
  const ready = new Map<string, {
    metadata: { uri: string; name: string; description: string; mimeType: string };
    markdown: () => string;
  }>();
  const errors = new Map<string, WorkflowResolutionError | BundleResolutionError>();

  function add(
    scheme: "workflow" | "bundle",
    entry: { id: string; title: string; description: string },
    prepare: () => () => string,
  ) {
    if (typeof entry?.id !== "string") return;
    let uri: string;
    try {
      uri = scheme + "://" + encodeURIComponent(entry.id);
    } catch {
      // A lone UTF-16 surrogate cannot be represented in a resource URI.
      return;
    }
    if (ready.has(uri) || errors.has(uri)) return;
    try {
      const markdown = prepare();
      const metadata = { uri, name: entry.title, description: entry.description, mimeType: "text/markdown" };
      ready.set(uri, { metadata, markdown });
    } catch (error) {
      if (!(error instanceof WorkflowResolutionError || error instanceof BundleResolutionError)) throw error;
      errors.set(uri, error);
    }
  }
  for (const workflow of registry.workflows) {
    add("workflow", workflow, () => {
      const validated = validateWorkflow(workflow, byId);
      return () => generateWorkflowMarkdown(validated, (id) => byId.get(id));
    });
  }
  for (const bundle of registry.bundles) {
    add("bundle", bundle, () => {
      const members = resolveBundleMembers(bundle, byId);
      return () => generateBundleMarkdown(members, bundle);
    });
  }
  return { ready, errors };
}

/** Build a transport-independent server with one coherent, live catalog. */
export async function createPromptServer(options: {
  env?: NodeJS.ProcessEnv;
  reloadIntervalMs?: number;
} = {}): Promise<Server> {
  const env = options.env ?? process.env;
  const reloadIntervalMs = Math.max(10, options.reloadIntervalMs ?? 2000);
  let registry: LoadedRegistry;
  try {
    registry = await loadRegistry(env, { offline: true, strict: true });
  } catch {
    // At startup there is no previous snapshot: retain the loader's offline
    // fallback, including any usable local records, until the sources recover.
    registry = await loadRegistry(env, { offline: true });
  }
  let catalog = compileCatalog(registry.prompts);
  let collections = compileCollectionResources(registry, catalog.promptsMap);
  let collectionFingerprint = JSON.stringify([registry.workflows, registry.bundles]);

  function getPrompt(id: string): Prompt | undefined {
    return catalog.promptsMap.get(id);
  }

  const server = new Server(
    {
      name: "jeffreysprompts",
      version,
    },
    {
      capabilities: {
        prompts: { listChanged: true },
        resources: { listChanged: true },
        tools: {},
      },
    }
  );

  let closed = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextRemoteAttempt = 0;
  function feedIdentity(settings: ReturnType<typeof loadConfig>["registry"]): string {
    return JSON.stringify([settings.remote, settings.verifyIntegrity ? settings.manifestUrl : null]);
  }
  let activeFeed = feedIdentity(loadConfig(env).registry);
  let lastReloadError: string | undefined;
  const lifetime = new AbortController();

  const keepCurrentCatalog = (error: unknown) => {
    if (closed) return;
    const message = error instanceof Error ? error.message : String(error);
    if (message !== lastReloadError) {
      console.error(`MCP catalog reload failed; keeping the previous catalog: ${message}`);
      lastReloadError = message;
    }
  };

  async function publish(next: LoadedRegistry, feedChanged = false): Promise<void> {
    if (closed) return;
    // A temporarily missing/invalid cache must not replace a live remote
    // catalog with the older embedded snapshot.
    if (!feedChanged && registry.source !== "bundled" && next.source === "bundled") return;
    const fingerprint = JSON.stringify(next.prompts);
    const promptsChanged = fingerprint !== catalog.fingerprint;
    const nextFingerprint = JSON.stringify([next.workflows, next.bundles]);
    if (!promptsChanged && nextFingerprint === collectionFingerprint) {
      registry = next;
      lastReloadError = undefined;
      return;
    }
    const nextCatalog = promptsChanged ? compileCatalog(next.prompts) : catalog;
    const nextCollections = compileCollectionResources(next, nextCatalog.promptsMap);
    registry = next;
    catalog = nextCatalog;
    collections = nextCollections;
    collectionFingerprint = nextFingerprint;
    lastReloadError = undefined;
    try {
      await Promise.all([
        ...(promptsChanged ? [server.sendPromptListChanged()] : []),
        server.sendResourceListChanged(),
      ]);
    } catch (error) {
      if (!closed) console.error("MCP catalog change notification failed:", error);
    }
  }

  async function reload(): Promise<void> {
    try {
      const feed = feedIdentity(loadConfig(env, { strict: true }).registry);
      const feedChanged = activeFeed !== feed;
      if (feedChanged) nextRemoteAttempt = 0;
      await publish(await loadRegistry(env, { offline: true, strict: true }), feedChanged);
      activeFeed = feed;
    } catch (error) {
      keepCurrentCatalog(error);
    }
    try {
      const settings = loadConfig(env, { strict: true }).registry;
      const fetchedAt = Date.parse(registry.meta?.fetchedAt ?? "");
      const stale = !Number.isFinite(fetchedAt) || Date.now() - fetchedAt >= settings.cacheTtl * 1000;
      if (!closed && settings.autoRefresh && stale && Date.now() >= nextRemoteAttempt) {
        nextRemoteAttempt = Date.now() + MIN_REMOTE_REFRESH_MS;
        await refreshRegistry(env, { signal: lifetime.signal, strict: true });
        // Re-read after the network request so edits made while it was in
        // flight are included, and partially written local files are rejected.
        await publish(await loadRegistry(env, { offline: true, strict: true }));
      }
    } catch (error) {
      keepCurrentCatalog(error);
    } finally {
      // Schedule only after completion: network timeouts cannot accumulate
      // overlapping refreshes, and MCP requests never start network activity.
      if (!closed) timer = setTimeout(() => void reload(), reloadIntervalMs).unref();
    }
  }

  server.oninitialized = () => {
    if (started || closed) return;
    started = true;
    void reload();
  };
  server.onclose = () => {
    closed = true;
    if (timer) clearTimeout(timer);
    lifetime.abort();
  };

  // MCP clients use these methods to populate their native prompt pickers.
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: catalog.prompts.map((prompt) => ({
      name: prompt.id,
      title: prompt.title,
      description: prompt.description,
      // The MCP SDK strips __proto__ from argument records, so it cannot be filled through this protocol.
      arguments: getPromptVariables(prompt).filter((variable) => variable.name !== "__proto__").map((variable) => ({
        name: variable.name,
        description: variable.description ?? variable.label,
        required: Boolean(variable.required && !variable.default?.trim()),
      })),
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const prompt = getPrompt(request.params.name);
    if (!prompt) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${request.params.name}`);
    }
    const template = { ...prompt, variables: getPromptVariables(prompt) };
    const values = request.params.arguments ?? {};
    const { missing, invalid } = validatePromptVariables(template, values);
    if (missing.length || invalid.length) {
      const issues = [
        ...(missing.length ? [`Missing required variables: ${missing.join(", ")}`] : []),
        ...invalid.map((issue) => issue.message),
      ];
      throw new McpError(ErrorCode.InvalidParams, issues.join(". "), { missing, invalid });
    }
    return {
      description: prompt.description,
      messages: [{ role: "user", content: { type: "text", text: renderPrompt(template, values) } }],
    };
  });

  // Advertise only collections whose entire Markdown document can be served.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        ...catalog.prompts.map((prompt) => ({
          uri: `prompt://${prompt.id}`,
          name: prompt.title,
          description: prompt.description,
          mimeType: "text/plain",
        })),
        ...Array.from(collections.ready.values(), (entry) => entry.metadata),
      ],
    };
  });

  // Read resources from the same in-memory snapshot used for discovery.
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;

    if (uri.startsWith("workflow://") || uri.startsWith("bundle://")) {
      const scheme = uri.slice(0, uri.indexOf(":"));
      let id: string;
      let key: string;
      try {
        id = decodeURIComponent(uri.slice(scheme.length + 3));
        key = scheme + "://" + encodeURIComponent(id);
      } catch {
        throw new McpError(ErrorCode.InvalidParams, `Invalid ${scheme} resource URI`, { uri });
      }
      const resource = collections.ready.get(key);
      if (!resource) {
        const error = collections.errors.get(key);
        const label = scheme === "workflow" ? "Workflow" : "Bundle";
        throw new McpError(ErrorCode.InvalidParams, error?.message ?? `${label} not found: ${id}`, {
          uri, code: error?.code ?? "not_found", missing: error?.missing,
        });
      }
      return { contents: [{ uri, mimeType: resource.metadata.mimeType, text: resource.markdown() }] };
    }

    if (!uri.startsWith("prompt://")) {
      throw new Error(`Unknown resource URI scheme: ${uri}`);
    }

    const id = uri.replace("prompt://", "");
    const prompt = getPrompt(id);

    if (!prompt) {
      throw new Error(`Prompt not found: ${id}`);
    }

    return {
      contents: [
        {
          uri,
          mimeType: "text/plain",
          text: prompt.content,
        },
      ],
    };
  });

  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "search_prompts",
          description:
            "Search JeffreysPrompts library by query, category, or tags. Returns matching prompts with relevance scores.",
          inputSchema: {
            type: "object" as const,
            properties: {
              query: {
                type: "string",
                description: "Search query (natural language description of what you need)",
              },
              category: {
                type: "string",
                description: "Filter by category (ideation, documentation, automation, etc.)",
              },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "Filter by tags",
              },
              limit: {
                type: "integer",
                description: "Maximum results to return (default: 5)",
                minimum: 1,
                maximum: 100,
              },
            },
            additionalProperties: false,
          },
        },
        {
          name: "render_prompt",
          description:
            "Render a prompt with variable substitution and optional context. Returns the fully rendered prompt text.",
          inputSchema: {
            type: "object" as const,
            properties: {
              id: {
                type: "string",
                description: "Prompt ID to render",
              },
              variables: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Variable values to substitute (e.g., {PROJECT_NAME: 'my-app'}). Supply file contents for file variables.",
              },
              context: {
                type: "string",
                description: "Additional context to append to the prompt",
              },
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
        {
          name: "render_workflow",
          description:
            "Compile an ordered workflow with shared variables, per-step overrides and context. Step IDs distinguish repeated prompts; inspect workflow:// resources for the step IDs. Supply literal file contents for file variables.",
          inputSchema: {
            type: "object" as const,
            properties: {
              id: { type: "string", description: "Workflow ID to compile" },
              variables: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Shared variable values for every step; per-step values take precedence.",
              },
              steps: {
                type: "object",
                description: "Overrides keyed by workflow step ID. Combined inputs must be at most 256 KiB.",
                additionalProperties: {
                  type: "object",
                  properties: {
                    variables: { type: "object", additionalProperties: { type: "string" } },
                    context: { type: "string", description: "Literal context appended to this step, at most 200 KiB." },
                  },
                  additionalProperties: false,
                },
              },
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
      ],
    };
  });

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const { prompts, promptsMap, searchIndex } = catalog;

    if (name === "search_prompts") {
      const parsed = SearchInput.safeParse(args ?? {});
      if (!parsed.success) {
        return toolError("invalid_arguments", "Invalid search arguments", { issues: parsed.error.issues });
      }
      const { query = "", category, tags, limit = 5 } = parsed.data;

      // Get base results (support category/tag filters without a query)
      const trimmedQuery = query.trim();
      let results = trimmedQuery
        ? searchPrompts(trimmedQuery, {
            limit: Math.max(limit * 3, 50),
            scorerIndex: searchIndex,
            promptsMap: promptsMap,
            category,
            tags,
          })
        : prompts.map((prompt) => ({ prompt, score: 0, matchedFields: [] }));

      // If no query, we must filter manually (searchPrompts isn't used)
      if (!trimmedQuery && category) {
        results = results.filter((r) => r.prompt.category === category);
      }
      if (!trimmedQuery && tags && tags.length > 0) {
        results = results.filter((r) =>
          tags.some((tag) => r.prompt?.tags?.includes(tag))
        );
      }

      const totalMatches = results.length;

      // Limit results
      results = results.slice(0, limit);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                results: results.map((r) => ({
                  id: r.prompt.id,
                  title: r.prompt.title,
                  description: r.prompt.description,
                  category: r.prompt.category,
                  tags: r.prompt.tags,
                  score: Math.round(r.score * 100) / 100,
                })),
                total: totalMatches,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === "render_workflow") {
      const parsed = RenderWorkflowInput.safeParse(args ?? {});
      if (!parsed.success) {
        return toolError("invalid_arguments", "Invalid workflow render arguments", { issues: parsed.error.issues });
      }
      const { id, ...rawInputs } = parsed.data;
      let inputs: ReturnType<typeof parseWorkflowInputs>;
      try {
        inputs = parseWorkflowInputs(rawInputs);
      } catch (error) {
        if (!(error instanceof WorkflowInputError)) throw error;
        const issues = [{ stepId: "", code: error.code, message: error.message }];
        return error.code === "invalid_inputs"
          ? toolError("invalid_arguments", "Invalid workflow render arguments", { issues })
          : toolError("workflow_compilation_failed", error.message, { issues });
      }
      const workflow = registry.workflows.find((entry) => entry?.id === id);
      if (!workflow) return toolError("not_found", "Workflow not found: " + id);
      let validated;
      try {
        validated = validateWorkflow(workflow, promptsMap);
      } catch (error) {
        if (!(error instanceof WorkflowResolutionError)) throw error;
        return toolError(error.code, error.message, { missing: error.missing });
      }
      const compiled = compileWorkflow(validated, (promptId) => promptsMap.get(promptId), inputs);
      if (!compiled.ok) {
        return toolError(
          "workflow_compilation_failed", compiled.issues.map((issue) => issue.message).join(" "),
          { issues: compiled.issues }
        );
      }
      const steps = new Map(compiled.steps.map((step) => [step.id, step.prompt]));
      const rendered = generateWorkflowMarkdown(validated, (_promptId, step) => steps.get(step.id));
      return {
        content: [{ type: "text", text: rendered }],
        structuredContent: { id, rendered, steps: compiled.steps },
      };
    }

    if (name === "render_prompt") {
      const parsed = RenderInput.safeParse(args ?? {});
      if (!parsed.success) {
        return toolError("invalid_arguments", "Invalid render arguments", { issues: parsed.error.issues });
      }
      const { id, variables = {}, context } = parsed.data;

      const prompt = promptsMap.get(id);
      if (!prompt) {
        return toolError("not_found", `Prompt not found: ${id}`);
      }

      const template = { ...prompt, variables: getPromptVariables(prompt) };
      const { missing, invalid } = validatePromptVariables(template, variables);
      if (missing.length > 0) {
        return toolError("missing_variables", `Missing required variables: ${missing.join(", ")}`, { missing });
      }
      if (invalid.length > 0) {
        return toolError("invalid_variables", invalid.map((issue) => issue.message).join("; "), { invalid });
      }

      let rendered = renderPrompt(template, variables);

      const boundedContext = truncateUtf8(Buffer.from(context ?? "", "utf-8"), MAX_CONTEXT_BYTES);
      if (boundedContext.text || boundedContext.truncated) {
        rendered += "\n\n---\n\n**Context:**\n" + boundedContext.text;
        if (boundedContext.truncated) {
          rendered += `\n\n[Context truncated to ${MAX_CONTEXT_BYTES} bytes]`;
        }
      }

      return {
        content: [{ type: "text", text: rendered }],
        structuredContent: {
          id,
          rendered,
          ...(context ? { context: { bytes: boundedContext.bytes, truncated: boundedContext.truncated } } : {}),
        },
      };
    }

    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  });

  return server;
}

/** Start the MCP server on stdio and stop background work on disconnect. */
export async function serveCommand(options: ServeOptions): Promise<void> {
  if (options.config) {
    printConfigSnippet();
    return;
  }

  const server = await createPromptServer();
  const stop = () => { void server.close().catch(() => undefined); };
  const interrupt = () => { process.exitCode = 130; stop(); };
  const terminate = () => { process.exitCode = 143; stop(); };
  const stopCatalog = server.onclose;
  server.onclose = () => {
    stopCatalog?.();
    process.stdin.off("end", stop);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  };
  process.stdin.once("end", stop);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    await server.connect(new StdioServerTransport());
  } catch (error) {
    await server.close();
    throw error;
  }
}

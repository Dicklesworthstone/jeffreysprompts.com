import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { getPrompt } from "@jeffreysprompts/core/prompts";
import { saveCredentials, type Credentials } from "../../src/lib/credentials";

const date = "2026-01-11T01:00:00.000Z";
const notePromptId = "11111111-1111-4111-8111-111111111111";
const cloudPromptId = "22222222-2222-4222-8222-222222222222";
const noteId = "33333333-3333-4333-8333-333333333333";
const collectionName = "Saved / Review";
const executable = join(import.meta.dir, "../../../../jfp.ts");

interface RequestRecord {
  path: string;
  method: string;
  body?: Record<string, unknown>;
}

interface FixtureCollection {
  id: string;
  name: string;
  description: string | null;
  promptIds: string[];
}

/** Wire payloads mirror premium's /cli/notes and /cli/collections routes. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "jfp-notes-collections-http-"));
  const config = join(directory, ".config", "jfp");
  const outputDirectory = join(directory, "exports");
  mkdirSync(config, { recursive: true });
  mkdirSync(outputDirectory);
  const publicPrompt = getPrompt("idea-wizard")!;
  const cloudPrompt = {
    id: cloudPromptId, title: "Cloud Release Review", description: null, category: "testing",
    content: "Review {{PROJECT}} before release. Current cloud instructions.", version: 3,
    metadata: {
      tags: ["release"],
      variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
      whenToUse: ["Before shipping a release"], tips: ["Check the release checklist"],
      examples: ["Review a database migration"],
    },
  };
  const writeRegistry = (includeStaleCloud = false) => {
    writeFileSync(join(config, "registry.json"), JSON.stringify({
      prompts: [publicPrompt, ...(includeStaleCloud ? [{
        ...publicPrompt, id: cloudPromptId, title: "Stale cached title", content: "STALE CLOUD COPY",
      }] : [])],
      version: "contract-fixture", bundles: [], workflows: [],
    }));
    writeFileSync(join(config, "registry.meta.json"), JSON.stringify({ cachedAt: new Date().toISOString() }));
  };
  writeFileSync(join(config, "config.json"), JSON.stringify({ registry: { autoRefresh: false } }));
  writeRegistry();

  const state = {
    notes: [] as Array<{ id: string; promptId: string; content: string; createdAt: string; updatedAt: string }>,
    collections: [{
      id: "44444444-4444-4444-8444-444444444444", name: collectionName, description: null,
      promptIds: [cloudPromptId, publicPrompt.id],
    }] as FixtureCollection[],
    requests: [] as RequestRecord[],
    override: undefined as undefined | ((entry: RequestRecord) => Response | undefined),
  };
  const ok = (data: unknown, status = 200) => Response.json({ ok: true, data }, { status });
  const error = (message: string, status: number) => Response.json({ ok: false, error: { message } }, { status });
  const summary = (collection: FixtureCollection) => ({
    id: collection.id, name: collection.name, description: collection.description,
    emoji: null, color: null, isPublic: false, promptCount: collection.promptIds.length,
    itemCount: collection.promptIds.length, createdAt: date, updatedAt: date,
  });
  const detail = (collection: FixtureCollection) => {
    const items = collection.promptIds.map((promptId, position) => ({
      promptId, position, notes: null, prompt: promptId === cloudPromptId ? cloudPrompt : null,
    }));
    return {
      ...summary(collection), isOwner: true, items,
      prompts: items.map((item) => ({
        id: item.promptId, title: item.prompt?.title ?? item.promptId,
        content: item.prompt?.content ?? null, description: item.prompt?.description ?? null,
        category: item.prompt?.category ?? null, metadata: item.prompt?.metadata ?? null,
        position: item.position,
      })),
    };
  };

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = request.method === "GET" ? undefined : await request.json() as Record<string, unknown>;
      const entry = { path, method: request.method, body };
      state.requests.push(entry);
      if (request.headers.get("authorization") !== "Bearer contract-token") return error("Missing token", 401);
      const override = state.override?.(entry);
      if (override) return override;

      if (path === `/api/cli/notes/${notePromptId}`) {
        if (request.method === "GET") return ok({
          promptId: notePromptId,
          notes: state.notes.map(({ promptId: _promptId, ...note }) => note),
        });
        if (request.method === "POST" && typeof body?.content === "string") {
          const note = { id: noteId, promptId: notePromptId, content: body.content, createdAt: date, updatedAt: date };
          state.notes.push(note);
          return ok(note, 201);
        }
        if (request.method === "DELETE") {
          const note = state.notes.find((item) => item.id === body?.noteId);
          if (!note) return error("Note not found", 404);
          state.notes = state.notes.filter((item) => item !== note);
          return ok({ deleted: true, noteId: note.id });
        }
      }
      if (path === "/api/cli/collections") {
        if (request.method === "GET") return ok({ collections: state.collections.map((collection) => ({
          ...summary(collection),
          items: collection.promptIds.map((promptId, position) => ({ promptId, position, notes: null })),
        })) });
        if (request.method === "POST" && typeof body?.name === "string") {
          if (state.collections.some((item) => item.name === body.name)) return error("Collection already exists", 409);
          const collection = {
            id: "55555555-5555-4555-8555-555555555555", name: body.name,
            description: typeof body.description === "string" ? body.description : null, promptIds: [],
          };
          state.collections.push(collection);
          return ok(summary(collection), 201);
        }
      }
      const collectionsPrefix = "/api/cli/collections/";
      if (path.startsWith(collectionsPrefix)) {
        const suffix = path.slice(collectionsPrefix.length);
        const addItems = suffix.endsWith("/items");
        const identifier = decodeURIComponent(addItems ? suffix.slice(0, -"/items".length) : suffix);
        const collection = state.collections.find((item) => item.id === identifier || item.name === identifier);
        if (!collection) return error("Collection not found", 404);
        if (request.method === "GET" && !addItems) return ok(detail(collection));
        if (request.method === "POST" && addItems && typeof body?.promptId === "string") {
          const promptId = body.promptId;
          if (![publicPrompt.id, cloudPromptId].includes(promptId)) return error("Prompt not found", 404);
          const receipt = { collection: { id: collection.id, name: collection.name } };
          if (collection.promptIds.includes(promptId)) {
            return ok({ ...receipt, added: false, alreadyExists: true, skipped: 1, promptIds: [promptId] });
          }
          collection.promptIds.push(promptId);
          return ok({ ...receipt, added: true, alreadyExists: false, skipped: 0, addedItems: [{
            id: "collection-item", promptId, position: collection.promptIds.length - 1, notes: null, addedAt: date,
          }] }, 201);
        }
      }
      if (path === `/api/cli/prompts/${cloudPromptId}` && request.method === "GET") {
        return ok({ ...cloudPrompt, createdAt: date, updatedAt: date });
      }
      return error("Unexpected endpoint", 404);
    },
  });
  const env = {
    ...process.env, JFP_HOME: directory, XDG_CONFIG_HOME: join(directory, ".config"),
    JFP_TOKEN: "contract-token", JFP_PREMIUM_API_URL: new URL("api", server.url).href,
    JFP_REGISTRY_URL: new URL("unexpected-registry", server.url).href,
  };
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, executable, ...args, "--json"], {
      cwd: outputDirectory, env, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(stderr).toBe("");
    return { exit, payload: JSON.parse(stdout) };
  };
  return { state, server, run, env, ok, error, detail, writeRegistry, outputDirectory, publicPrompt, cloudPrompt };
}

describe("collection relationships in executable graph exports", () => {
  it("joins hydrated and registry members by ID and emits usable JSON, DOT and Mermaid", async () => {
    const test = fixture();
    try {
      test.writeRegistry(true);
      const collection = test.state.collections[0]!;
      collection.name = 'Team "Release"';
      for (const format of ["json", "dot", "mermaid"]) {
        const result = await test.run("graph", "export", "--include-collections", "--include-meta", "--format", format);
        expect(result.exit).toBe(0);
        expect(result.payload.warnings).toBeUndefined();
        expect(result.payload.nodes).toContainEqual({ type: "collection", id: collection.name, title: collection.name });
        expect(result.payload.nodes).toContainEqual({ type: "prompt", id: cloudPromptId, title: test.cloudPrompt.title });
        expect(result.payload.nodes).toContainEqual({ type: "prompt", id: test.publicPrompt.id, title: test.publicPrompt.title });
        expect(result.payload.edges).toContainEqual({ type: "prompt->collection", from: cloudPromptId, to: collection.name });
        expect(result.payload.edges).toContainEqual({ type: "prompt->collection", from: test.publicPrompt.id, to: collection.name });
        expect(result.payload.edges).toContainEqual({ type: "prompt->tag", from: cloudPromptId, to: "release" });
        expect(result.payload.edges).toContainEqual({ type: "prompt->category", from: cloudPromptId, to: "testing" });
        if (format === "dot") expect(result.payload.graph).toContain(JSON.stringify("collection:" + collection.name));
        if (format === "mermaid") expect(result.payload.graph).toContain("-->|collection|");
        expect(JSON.stringify(result.payload)).not.toContain(test.cloudPrompt.content);
      }
      expect(test.state.requests.map((r) => r.path)).toEqual(
        Array(3).fill(["/api/cli/collections", "/api/cli/collections/" + collection.id]).flat()
      );
    } finally {
      test.server.stop(true);
    }
  });

  it("omits malformed detail relationships with a warning", async () => {
    const test = fixture();
    try {
      const collection = test.state.collections[0]!;
      const detail = test.detail(collection);
      test.state.override = (entry) => entry.path.endsWith("/" + collection.id)
        ? test.ok({ ...detail, id: "different-collection" }) : undefined;
      const result = await test.run("graph", "export", "--include-collections");
      expect(result.payload.warnings.join(" ")).toContain("Mismatched collection");
      expect(result.payload.edges.filter((edge: { type: string }) => edge.type === "prompt->collection")).toEqual([]);
      expect(JSON.stringify(result.payload)).not.toContain(test.cloudPrompt.title);
    } finally {
      test.server.stop(true);
    }
  });

  it("never emits a mixed graph when the stored account changes during collection requests", async () => {
    const test = fixture();
    try {
      test.env.JFP_TOKEN = "";
      const creds: Credentials = {
        access_token: "contract-token", email: "first@example.com", tier: "premium", user_id: "first",
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      };
      await saveCredentials(creds, test.env);
      test.state.override = (entry) => {
        if (entry.path !== "/api/cli/collections") return;
        writeFileSync(join(test.env.XDG_CONFIG_HOME, "jfp", "credentials.json"), JSON.stringify({
          ...creds, access_token: "different-token", user_id: "second",
        }));
      };
      const result = await test.run("graph", "export", "--include-collections");
      expect(result.exit).toBe(1);
      expect(result.payload.code).toBe("session_changed");
      expect(result.payload.nodes).toBeUndefined();
      expect(result.payload.edges).toBeUndefined();
    } finally {
      test.server.stop(true);
    }
  });
});

describe("notes through the executable and canonical HTTP API", () => {
  it("creates, lists and deletes notes on an unsynced personal prompt", async () => {
    const test = fixture();
    try {
      expect((await test.run("notes", notePromptId)).payload).toEqual({ prompt_id: notePromptId, notes: [], count: 0 });
      const added = await test.run("notes", notePromptId, "--add", "  Keep the release checklist nearby.  ");
      expect(added.exit).toBe(0);
      expect(added.payload).toEqual({ added: true, prompt_id: notePromptId, note: {
        id: noteId, prompt_id: notePromptId, content: "Keep the release checklist nearby.",
        created_at: date, updated_at: date,
      } });
      const listed = await test.run("notes", notePromptId);
      expect(listed.exit).toBe(0);
      expect(listed.payload.notes).toEqual([added.payload.note]);
      const deleted = await test.run("notes", notePromptId, "--delete", noteId);
      expect(deleted.exit).toBe(0);
      expect(deleted.payload).toEqual({ deleted: true, prompt_id: notePromptId, note_id: noteId });
      expect((await test.run("notes", notePromptId)).payload.count).toBe(0);
      expect(test.state.requests.map(({ path, method }) => [path, method])).toEqual(
        ["GET", "POST", "GET", "DELETE", "GET"].map((method) => [`/api/cli/notes/${notePromptId}`, method])
      );
      expect(test.state.requests[1]?.body).toEqual({ content: "Keep the release checklist nearby." });
      expect(test.state.requests[3]?.body).toEqual({ noteId });
    } finally {
      test.server.stop(true);
    }
  });

  it.each([
    { action: "list", args: [], data: { promptId: notePromptId } },
    { action: "list other prompt", args: [], data: { promptId: cloudPromptId, notes: [] } },
    { action: "add missing note", args: ["--add", "Keep this note"], data: {} },
    { action: "add other prompt", args: ["--add", "Keep this note"], data: {
      id: noteId, promptId: cloudPromptId, content: "Keep this note", createdAt: date, updatedAt: date,
    } },
    { action: "delete wrong note", args: ["--delete", noteId], data: { deleted: true, noteId: "other-note" } },
  ])("rejects an invalid success response: $action", async ({ args, data }) => {
    const test = fixture();
    try {
      test.state.override = () => test.ok(data);
      const result = await test.run("notes", notePromptId, ...args);
      expect(result.exit).toBe(1);
      expect(result.payload).toMatchObject({ error: true, code: "invalid_response" });
      expect(result.payload.added).toBeUndefined();
      expect(result.payload.deleted).toBeUndefined();
    } finally {
      test.server.stop(true);
    }
  });

  it.each([
    { status: 401, message: "Session expired", code: "authentication_required" },
    { status: 403, message: "Premium subscription required", code: "premium_required" },
    { status: 404, message: "Prompt not found", code: "not_found" },
  ])("preserves server authorization errors: $status", async ({ status, message, code }) => {
    const test = fixture();
    try {
      test.state.override = () => test.error(message, status);
      const result = await test.run("notes", notePromptId, "--add", "A note");
      expect(result.exit).toBe(1);
      expect(result.payload.code).toBe(code);
      expect(test.state.notes).toEqual([]);
    } finally {
      test.server.stop(true);
    }
  });
});

describe("collections through the executable and canonical HTTP API", () => {
  it("creates and fills a collection, recognizes duplicate membership, and exports cloud and registry content in order", async () => {
    const test = fixture();
    try {
      const name = "Team / Release";
      const created = await test.run("collections", "create", name, "--description", "Release prompts");
      expect(created.exit).toBe(0);
      expect(created.payload).toMatchObject({ created: true, collection: { name, promptCount: 0 } });
      const added = await test.run("collections", "add", name, cloudPromptId);
      expect(added.exit).toBe(0);
      expect(added.payload).toMatchObject({ added: true, already_exists: false, prompt_id: cloudPromptId });
      expect(test.state.requests.at(-1)).toMatchObject({
        path: `/api/cli/collections/${encodeURIComponent(name)}/items`, method: "POST", body: { promptId: cloudPromptId },
      });
      const duplicate = await test.run("collections", name, "--add", cloudPromptId);
      expect(duplicate.exit).toBe(0);
      expect(duplicate.payload).toMatchObject({ added: false, already_exists: true, prompt_id: cloudPromptId });
      expect((await test.run("collections", "add", name, test.publicPrompt.id)).exit).toBe(0);
      const listed = await test.run("collections");
      expect(listed.exit).toBe(0);
      expect(listed.payload.count).toBe(2);
      expect(listed.payload.collections.find((item: { name: string }) => item.name === name).promptCount).toBe(2);
      const shown = await test.run("collections", name);
      expect(shown.exit).toBe(0);
      expect(shown.payload.items.map((item: { id: string }) => item.id)).toEqual([cloudPromptId, test.publicPrompt.id]);

      const beforeExport = test.state.requests.length;
      const stdout = await test.run("collections", name, "--export", "--stdout");
      expect(stdout.exit).toBe(0);
      expect(stdout.payload.success).toBe(true);
      expect(stdout.payload.exported.map((item: { id: string }) => item.id)).toEqual([cloudPromptId, test.publicPrompt.id]);
      const cloudMarkdown = stdout.payload.exported[0].content;
      expect(cloudMarkdown).toContain(test.cloudPrompt.content);
      expect(cloudMarkdown).toContain("**Version:** 3");
      expect(cloudMarkdown).toContain("Before shipping a release");
      expect(cloudMarkdown).toContain("Check the release checklist");
      expect(cloudMarkdown).toContain("Review a database migration");
      expect(stdout.payload.exported[1].content).toContain(test.publicPrompt.content);
      expect(test.state.requests.slice(beforeExport).map((entry) => entry.path)).toEqual([
        `/api/cli/collections/${encodeURIComponent(name)}`,
      ]);

      const files = await test.run("collections", "export", name);
      expect(files.exit).toBe(0);
      expect(files.payload.success).toBe(true);
      expect(readFileSync(join(test.outputDirectory, `${cloudPromptId}.md`), "utf8")).toBe(cloudMarkdown);
      expect(readFileSync(join(test.outputDirectory, `${test.publicPrompt.id}.md`), "utf8"))
        .toBe(stdout.payload.exported[1].content);
    } finally {
      test.server.stop(true);
    }
  }, 15000);

  it("uses current hydrated collection content before an older local copy", async () => {
    const test = fixture();
    try {
      test.writeRegistry(true);
      const result = await test.run("collections", "export", collectionName, "--stdout");
      expect(result.exit).toBe(0);
      expect(result.payload.exported[0].content).toContain(test.cloudPrompt.content);
      expect(result.payload.exported[0].content).not.toContain("STALE CLOUD COPY");
      expect(test.state.requests).toHaveLength(1);
    } finally {
      test.server.stop(true);
    }
  });

  it.each([
    { action: "list", args: ["collections"], data: {} },
    { action: "show", args: ["collections", collectionName], data: {} },
    { action: "export", args: ["collections", "export", collectionName], data: {} },
    { action: "create", args: ["collections", "create", "New Collection"], data: {} },
    { action: "add other prompt", args: ["collections", "add", collectionName, "idea-wizard"], data: {
      added: true, alreadyExists: false, collection: { id: "collection", name: collectionName },
      addedItems: [{ promptId: "different-prompt" }],
    } },
  ])("does not report success or an empty collection for malformed data: $action", async ({ args, data }) => {
    const test = fixture();
    try {
      test.state.override = () => test.ok(data);
      const result = await test.run(...args);
      expect(result.exit).toBe(1);
      expect(result.payload).toMatchObject({ error: true, code: "invalid_response" });
      expect(readdirSync(test.outputDirectory)).toEqual([]);
    } finally {
      test.server.stop(true);
    }
  });

  it("rejects incomplete collection membership before writing export files", async () => {
    const test = fixture();
    try {
      const data = test.detail(test.state.collections[0]!);
      data.prompts.pop();
      test.state.override = () => test.ok(data);
      const result = await test.run("collections", "export", collectionName);
      expect(result.exit).toBe(1);
      expect(result.payload.code).toBe("invalid_response");
      expect(readdirSync(test.outputDirectory)).toEqual([]);
    } finally {
      test.server.stop(true);
    }
  });

  it("recognizes the canonical receipt when a concurrent request already inserted the item", async () => {
    const test = fixture();
    try {
      test.state.override = () => test.ok({
        added: false, alreadyExists: true, collection: { id: "collection", name: collectionName },
        addedItems: [], skipped: 1,
      });
      const result = await test.run("collections", "add", collectionName, "idea-wizard");
      expect(result.exit).toBe(0);
      expect(result.payload).toMatchObject({ added: false, already_exists: true });
    } finally {
      test.server.stop(true);
    }
  });
});

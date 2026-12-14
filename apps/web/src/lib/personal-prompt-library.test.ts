import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt, PromptVariable } from "@jeffreysprompts/core/prompts";
import {
  MAX_PERSONAL_PROMPT_BYTES,
  parsePersonalPromptDefinition,
  parsePersonalPromptJson,
  serializePersonalPrompt,
  parseSavedPersonalPromptRecord,
  readSavedPersonalPromptRecords,
} from "./personal-prompt-record";
import {
  PERSONAL_PROMPT_PREFIX,
  getSavedPersonalPrompt,
  savePersonalPrompt,
  removeSavedPersonalPrompt,
  usePersonalPromptLibrary,
  type SavedPersonalPrompt,
} from "./personal-prompt-library";

const definition: Prompt = {
  id: "personal-release-review",
  title: "Personal release review",
  description: "Use my own release checklist with reusable inputs.",
  category: "debugging",
  tags: ["release", "personal"],
  author: "Local author",
  twitter: "@local_writer",
  version: "2.3.4",
  featured: false,
  difficulty: "advanced",
  estimatedTokens: 320.5,
  created: "2026-12-14",
  updatedAt: "2026-12-15",
  content: "Review {{PROJECT}} in {{MODE}} mode.\nRead {{NOTES}} and {{PATCH}} from {{ROOT}}.\nVerify {{PROJECT}} again.\n",
  variables: [
    {
      name: "PROJECT", label: "Project", description: "Keep this\nsecond line.",
      type: "text", required: true, default: " My project ",
    },
    {
      name: "MODE", label: "Mode", type: "select", required: true,
      options: ["brief", " thorough "], default: " thorough ",
    },
    {
      name: "NOTES", label: "Notes", type: "multiline", required: false,
      default: "First line\nSecond line\n",
    },
    { name: "PATCH", label: "Patch", type: "file", required: false, default: "" },
    { name: "ROOT", label: "Root", type: "path", default: "./src" },
  ],
  whenToUse: ["Before a release", "After a migration\nwith follow-up"],
  tips: ["Retain exact whitespace.\n", ""],
  examples: ["A reviewed release candidate"],
  changelog: [{
    version: "2.3.4", date: "2026-12-15", type: "improvement",
    summary: "Add another check.\nKeep its context.",
  }],
};
const encoder = new TextEncoder();
const previousLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: undefined });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  if (previousLocks) Object.defineProperty(window.navigator, "locks", previousLocks);
  else Reflect.deleteProperty(window.navigator, "locks");
});

describe("personal prompt definitions", () => {
  it("round-trips all metadata, template fields, and authored whitespace without shared input objects", () => {
    const parsed = parsePersonalPromptDefinition(definition);
    expect(parsed).toEqual(definition);
    expect(parsed).not.toBe(definition);
    expect(parsed.variables?.[0]).not.toBe(definition.variables?.[0]);

    const exported = serializePersonalPrompt(definition);
    expect(exported).toContain('\n  "id"');
    expect(exported.endsWith("\n")).toBe(true);
    expect(parsePersonalPromptJson(exported)).toEqual(definition);
  });

  it("rejects unknown definition, variable, and changelog fields instead of losing them", () => {
    const invalid = [
      { ...definition, values: { PROJECT: "A prepared value" } },
      { ...definition, context: "Private preparation notes" },
      { ...definition, preparedContent: "Rendered prompt" },
      { ...definition, contentHtml: "<p>A rendered prompt</p>" },
      { ...definition, variables: [{ ...definition.variables![0], value: "A filled input" }] },
      { ...definition, changelog: [{ ...definition.changelog![0], notes: "Unknown metadata" }] },
    ];
    for (const value of invalid) {
      expect(() => parsePersonalPromptDefinition(value)).toThrow("Invalid personal prompt");
      expect(() => parsePersonalPromptJson(JSON.stringify(value))).toThrow("Invalid personal prompt");
    }
  });

  it("rejects duplicate variable definitions while allowing repeated template placeholders", () => {
    expect(() => parsePersonalPromptDefinition({
      ...definition,
      variables: [definition.variables![0], { ...definition.variables![0], label: "Another project" }],
    })).toThrow("Variable names must be unique");
    expect(parsePersonalPromptDefinition(definition).content).toBe(definition.content);
  });

  it.each([
    { options: undefined },
    { options: [] },
    { options: ["", "brief"] },
    { options: ["   ", "brief"] },
    { options: ["brief", "brief"] },
    { options: ["brief"], default: "outside" },
  ])("rejects unusable select metadata: %j", (metadata) => {
    const variable: PromptVariable = { name: "MODE", label: "Mode", type: "select", ...metadata };
    expect(() => parsePersonalPromptDefinition({ ...definition, variables: [variable] }))
      .toThrow("Invalid personal prompt");
  });

  it("bounds UTF-8 imports and definitions before returning or exporting oversized content", () => {
    const oversized = { ...definition, content: "🙂".repeat(MAX_PERSONAL_PROMPT_BYTES / 4) };
    const json = JSON.stringify(oversized);
    expect(json.length).toBeLessThan(MAX_PERSONAL_PROMPT_BYTES);
    expect(encoder.encode(json).byteLength).toBeGreaterThan(MAX_PERSONAL_PROMPT_BYTES);
    expect(() => parsePersonalPromptJson(json)).toThrow("256 KiB");
    expect(() => parsePersonalPromptDefinition(oversized)).toThrow("256 KiB");
    expect(() => serializePersonalPrompt(oversized)).toThrow("256 KiB");
    expect(() => parsePersonalPromptJson(" ".repeat(MAX_PERSONAL_PROMPT_BYTES) + "{}")).toThrow("256 KiB");
    expect(() => parsePersonalPromptJson('{"content":')).toThrow("JSON could not be read");
  });

  it("uses compact JSON when indentation would make an otherwise valid file too large", () => {
    const overhead = encoder.encode(JSON.stringify({ ...definition, content: "" })).byteLength;
    const largest = { ...definition, content: "x".repeat(MAX_PERSONAL_PROMPT_BYTES - overhead) };
    const exported = serializePersonalPrompt(largest);
    expect(encoder.encode(exported).byteLength).toBe(MAX_PERSONAL_PROMPT_BYTES);
    expect(exported).toBe(JSON.stringify(parsePersonalPromptDefinition(largest)));
    expect(parsePersonalPromptJson(exported)).toEqual(largest);
  });
});

describe("personal prompt library", () => {
  it("stores independent copies with the same prompt ID and updates only the selected library record", async () => {
    localStorage.setItem("unrelated-catalog", "keep");
    const first = await savePersonalPrompt(definition);
    const second = await savePersonalPrompt({ ...definition, title: "Independent copy" });
    expect(first.id).not.toBe(second.id);
    expect(first.prompt.id).toBe(second.prompt.id);
    expect(getSavedPersonalPrompt(first.id).prompt).toEqual(definition);
    expect(parseSavedPersonalPromptRecord(
      PERSONAL_PROMPT_PREFIX + first.id,
      localStorage.getItem(PERSONAL_PROMPT_PREFIX + first.id)!,
    )).toEqual(first);

    const updated = await savePersonalPrompt({ ...definition, title: "Renamed prompt" }, {
      id: first.id, revision: first.revision,
    });
    expect(updated.id).toBe(first.id);
    expect(updated.createdAt).toBe(first.createdAt);
    expect(updated.revision).not.toBe(first.revision);
    expect(getSavedPersonalPrompt(second.id)).toEqual(second);
    expect(localStorage.getItem("unrelated-catalog")).toBe("keep");
    expect(localStorage.length).toBe(3);
  });

  it("rejects stale updates and removals without replacing or deleting newer edits", async () => {
    const original = await savePersonalPrompt(definition);
    const reference = { id: original.id, revision: original.revision };
    const updated = await savePersonalPrompt({ ...definition, title: "Edited elsewhere" }, reference);
    await expect(savePersonalPrompt({ ...definition, title: "Stale edits" }, reference))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(removeSavedPersonalPrompt(reference)).rejects.toMatchObject({ code: "conflict" });
    expect(getSavedPersonalPrompt(original.id)).toEqual(updated);

    await removeSavedPersonalPrompt({ id: updated.id, revision: updated.revision });
    await expect(savePersonalPrompt(definition, { id: updated.id, revision: updated.revision }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(localStorage.length).toBe(0);
  });

  it("checks revisions inside Web Locks so only one competing update can succeed", async () => {
    const queues = new Map<string, Promise<unknown>>();
    const request = vi.fn((name: string, operation: () => unknown) => {
      const next = (queues.get(name) ?? Promise.resolve()).then(operation);
      queues.set(name, next.catch(() => {}));
      return next;
    });
    Object.defineProperty(window.navigator, "locks", { configurable: true, value: { request } });
    const original = await savePersonalPrompt(definition);
    const reference = { id: original.id, revision: original.revision };
    const results = await Promise.allSettled([
      savePersonalPrompt({ ...definition, title: "First editor" }, reference),
      savePersonalPrompt({ ...definition, title: "Second editor" }, reference),
    ]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    expect(getSavedPersonalPrompt(original.id).prompt.title).toBe("First editor");
    expect(request.mock.calls.slice(1).map(([name]) => name)).toEqual([
      PERSONAL_PROMPT_PREFIX + original.id, PERSONAL_PROMPT_PREFIX + original.id,
    ]);
  });

  it("captures the selected record and revision before a save waits for its lock", async () => {
    const first = await savePersonalPrompt(definition);
    const second = await savePersonalPrompt({ ...definition, title: "Unrelated prompt" });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: (_name: string, operation: () => unknown) => waiting.then(operation) },
    });
    const reference = { id: first.id, revision: first.revision };
    const saving = savePersonalPrompt({ ...definition, title: "Saved to the opened record" }, reference);
    reference.id = second.id;
    reference.revision = second.revision;
    release();
    const saved = await saving;
    expect(saved.id).toBe(first.id);
    expect(getSavedPersonalPrompt(first.id).prompt.title).toBe("Saved to the opened record");
    expect(getSavedPersonalPrompt(second.id)).toEqual(second);
  });

  it("preserves the stored record when storage is full or removal is unavailable", async () => {
    const original = await savePersonalPrompt(definition);
    const reference = { id: original.id, revision: original.revision };
    const write = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exhausted", "QuotaExceededError");
    });
    await expect(savePersonalPrompt({ ...definition, title: "Unsaved edit" }, reference))
      .rejects.toMatchObject({
        code: "storage", message: expect.stringContaining("Download editable JSON"),
      });
    write.mockRestore();
    expect(getSavedPersonalPrompt(original.id)).toEqual(original);

    const remove = vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    await expect(removeSavedPersonalPrompt(reference)).rejects.toMatchObject({ code: "storage" });
    remove.mockRestore();
    expect(getSavedPersonalPrompt(original.id)).toEqual(original);
  });

  it("rejects invalid definitions and references before any storage writes", async () => {
    const write = vi.spyOn(window.localStorage, "setItem");
    await expect(savePersonalPrompt({ ...definition, values: { PROJECT: "Prepared context" } }))
      .rejects.toMatchObject({ code: "invalid" });
    await expect(savePersonalPrompt({ ...definition, content: "x".repeat(MAX_PERSONAL_PROMPT_BYTES) }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("256 KiB") });
    const reference = { id: "not-a-uuid", revision: crypto.randomUUID() };
    await expect(savePersonalPrompt(definition, reference)).rejects.toMatchObject({ code: "invalid" });
    await expect(removeSavedPersonalPrompt(reference)).rejects.toMatchObject({ code: "invalid" });
    expect(write).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it("keeps corrupt and unknown records untouched while exposing valid entries and recovery counts", async () => {
    const valid = await savePersonalPrompt(definition);
    const future = { ...valid, id: crypto.randomUUID(), schemaVersion: 2 };
    const unknown = { ...valid, id: crypto.randomUUID(), preparedValues: { PROJECT: "Private" } };
    const damaged = new Map([
      [PERSONAL_PROMPT_PREFIX + crypto.randomUUID(), "{unreadable"],
      [PERSONAL_PROMPT_PREFIX + future.id, JSON.stringify(future)],
      [PERSONAL_PROMPT_PREFIX + unknown.id, JSON.stringify(unknown)],
      [PERSONAL_PROMPT_PREFIX + crypto.randomUUID(), JSON.stringify(valid)],
      [PERSONAL_PROMPT_PREFIX + crypto.randomUUID(), " ".repeat(MAX_PERSONAL_PROMPT_BYTES + 1025)],
    ]);
    for (const [key, raw] of damaged) localStorage.setItem(key, raw);
    expect(readSavedPersonalPromptRecords(localStorage)).toEqual({
      entries: [valid], unreadableCount: damaged.size, storageUnavailable: false,
    });
    const { result } = renderHook(() => usePersonalPromptLibrary());
    expect(result.current.entries).toEqual([valid]);
    expect(result.current.unreadableCount).toBe(damaged.size);
    await act(async () => { await savePersonalPrompt({ ...definition, title: "Separate copy" }); });
    for (const [key, raw] of damaged) expect(localStorage.getItem(key)).toBe(raw);
    expect(result.current.entries).toHaveLength(2);
    expect(() => getSavedPersonalPrompt(future.id)).toThrow("stored data has been left unchanged");
  });

  it("refreshes all subscribers after local writes, external edits, and storage clears", async () => {
    const first = renderHook(() => usePersonalPromptLibrary());
    const second = renderHook(() => usePersonalPromptLibrary());
    expect(first.result.current.ready).toBe(true);
    let saved!: SavedPersonalPrompt;
    await act(async () => { saved = await savePersonalPrompt(definition); });
    expect(first.result.current.entries).toEqual([saved]);
    expect(second.result.current.entries).toEqual([saved]);

    const changed = {
      ...saved, revision: crypto.randomUUID(),
      prompt: { ...definition, title: "Changed in another tab" },
    };
    act(() => {
      localStorage.setItem(PERSONAL_PROMPT_PREFIX + saved.id, JSON.stringify(changed));
      window.dispatchEvent(new StorageEvent("storage", { key: PERSONAL_PROMPT_PREFIX + saved.id }));
    });
    expect(first.result.current.entries[0]).toEqual(changed);
    expect(second.result.current.entries[0]).toEqual(changed);
    expect(getSavedPersonalPrompt(saved.id)).toEqual(changed);
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(first.result.current.entries).toEqual([]);
    expect(second.result.current.entries).toEqual([]);
  });

  it("reports unavailable storage instead of treating it as a usable empty library", () => {
    localStorage.setItem("unrelated", "keep");
    vi.spyOn(window.localStorage, "key").mockImplementation(() => { throw new Error("Storage disabled"); });
    const { result } = renderHook(() => usePersonalPromptLibrary());
    expect(result.current.ready).toBe(true);
    expect(result.current.storageError).toContain("Could not read your personal prompt library");
    expect(localStorage.getItem("unrelated")).toBe("keep");
  });
});

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import {
  getSavedWorkflow, removeSavedWorkflow, saveWorkflow, useWorkflowLibrary, SAVED_WORKFLOW_PREFIX,
} from "./workflow-library";

const definition: Workflow = {
  id: "release-review", title: "Release review", description: "Review and verify",
  whenToUse: ["Before a release"],
  steps: [
    { id: "review", promptId: "idea-wizard", note: "Keep the first findings\nincluding their order." },
    { id: "missing", promptId: "unavailable-prompt", note: "Retain this authored step." },
    { id: "repeat", promptId: "idea-wizard", note: "Review the same prompt again." },
  ],
};
const previousLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");

describe("saved workflow library", () => {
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

  it("saves independent entries and round-trips repeated and unresolved steps with exact notes", async () => {
    const first = await saveWorkflow(definition);
    const second = await saveWorkflow({ ...definition, title: "A second workflow" });
    expect(first.id).not.toBe(second.id);
    expect(localStorage.length).toBe(2);
    expect(getSavedWorkflow(first.id).workflow).toEqual(definition);
    expect(getSavedWorkflow(second.id).workflow.title).toBe("A second workflow");

    const renamed = await saveWorkflow({ ...definition, title: "Renamed workflow" }, { id: first.id, revision: first.revision });
    expect(renamed.id).toBe(first.id);
    expect(renamed.createdAt).toBe(first.createdAt);
    expect(renamed.revision).not.toBe(first.revision);
    expect(localStorage.length).toBe(2);
    expect(getSavedWorkflow(second.id)).toEqual(second);
  });

  it("rejects resolved prompt snapshots and session inputs instead of persisting them", async () => {
    await expect(saveWorkflow({ ...definition, inputs: { context: "Private context" } })).rejects.toMatchObject({ code: "invalid" });
    await expect(saveWorkflow({ ...definition, prompts: [{ content: "Authorized shared content" }] })).rejects.toMatchObject({ code: "invalid" });
    await expect(saveWorkflow({
      ...definition, steps: [{ ...definition.steps[0], variables: { PROJECT: "Private project" } }],
    })).rejects.toMatchObject({ code: "invalid" });
    expect(localStorage.length).toBe(0);
  });

  it("rejects oversized workflow definitions before writing any data", async () => {
    await expect(saveWorkflow({
      ...definition,
      steps: Array.from({ length: 100 }, (_, index) => ({ id: `step-${index}`, promptId: "idea-wizard", note: "n".repeat(4000) })),
    })).rejects.toThrow("256 KiB");
    expect(localStorage.length).toBe(0);
  });

  it("rejects stale saves and removals while preserving the current revision", async () => {
    const original = await saveWorkflow(definition);
    const reference = { id: original.id, revision: original.revision };
    const updated = await saveWorkflow({ ...definition, title: "Edited elsewhere" }, reference);
    await expect(saveWorkflow({ ...definition, title: "My stale edits" }, reference)).rejects.toMatchObject({ code: "conflict" });
    await expect(removeSavedWorkflow(reference)).rejects.toMatchObject({ code: "conflict" });
    expect(getSavedWorkflow(original.id)).toEqual(updated);

    await removeSavedWorkflow({ id: updated.id, revision: updated.revision });
    await expect(saveWorkflow(definition, { id: updated.id, revision: updated.revision })).rejects.toMatchObject({ code: "conflict" });
    expect(localStorage.length).toBe(0);
  });

  it("serializes competing saves through Web Locks and checks revisions inside the lock", async () => {
    const queues = new Map<string, Promise<unknown>>();
    const request = vi.fn((name: string, operation: () => unknown) => {
      const next = (queues.get(name) ?? Promise.resolve()).then(operation);
      queues.set(name, next.catch(() => {}));
      return next;
    });
    Object.defineProperty(window.navigator, "locks", { configurable: true, value: { request } });
    const original = await saveWorkflow(definition);
    const reference = { id: original.id, revision: original.revision };
    const results = await Promise.allSettled([
      saveWorkflow({ ...definition, title: "First editor" }, reference),
      saveWorkflow({ ...definition, title: "Second editor" }, reference),
    ]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    expect(getSavedWorkflow(original.id).workflow.title).toBe("First editor");
    expect(request.mock.calls.slice(1).map(([name]) => name)).toEqual([
      SAVED_WORKFLOW_PREFIX + original.id, SAVED_WORKFLOW_PREFIX + original.id,
    ]);
  });

  it("reports storage failures without replacing an existing saved workflow", async () => {
    const original = await saveWorkflow(definition);
    const write = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exhausted", "QuotaExceededError");
    });
    await expect(saveWorkflow({ ...definition, title: "Unsaved edit" }, {
      id: original.id, revision: original.revision,
    })).rejects.toMatchObject({ code: "storage", message: expect.stringContaining("Download editable JSON") });
    write.mockRestore();
    expect(getSavedWorkflow(original.id)).toEqual(original);
  });

  it("refreshes subscribers after local saves and external changes without a shared array", async () => {
    const first = renderHook(() => useWorkflowLibrary());
    const second = renderHook(() => useWorkflowLibrary());
    expect(first.result.current.ready).toBe(true);
    let saved!: Awaited<ReturnType<typeof saveWorkflow>>;
    await act(async () => { saved = await saveWorkflow(definition); });
    expect(first.result.current.entries).toHaveLength(1);
    expect(second.result.current.entries[0]).toEqual(saved);

    const changed = { ...saved, revision: crypto.randomUUID(), workflow: { ...definition, title: "Changed in another tab" } };
    act(() => {
      localStorage.setItem(SAVED_WORKFLOW_PREFIX + saved.id, JSON.stringify(changed));
      window.dispatchEvent(new StorageEvent("storage", { key: SAVED_WORKFLOW_PREFIX + saved.id }));
    });
    expect(first.result.current.entries[0].workflow.title).toBe("Changed in another tab");
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(second.result.current.entries).toEqual([]);
  });

  it("keeps unreadable entries untouched while exposing valid workflows and a recovery warning", async () => {
    const valid = await saveWorkflow(definition);
    const corruptKey = SAVED_WORKFLOW_PREFIX + crypto.randomUUID();
    localStorage.setItem(corruptKey, "{unreadable");
    const { result } = renderHook(() => useWorkflowLibrary());
    expect(result.current.entries).toEqual([valid]);
    expect(result.current.unreadableCount).toBe(1);
    await act(async () => { await saveWorkflow({ ...definition, title: "A separate copy" }); });
    expect(localStorage.getItem(corruptKey)).toBe("{unreadable");
  });

  it("shows unavailable storage as an error instead of an empty usable library", () => {
    vi.spyOn(window.localStorage, "key").mockImplementation(() => { throw new Error("Storage disabled"); });
    localStorage.setItem("unrelated", "value");
    const { result } = renderHook(() => useWorkflowLibrary());
    expect(result.current.ready).toBe(true);
    expect(result.current.storageError).toContain("Could not read your workflow library");
  });
});

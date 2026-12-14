import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { getSavedWorkflow, saveWorkflow, SAVED_WORKFLOW_PREFIX, type SavedWorkflow } from "@/lib/workflow-library";
import { handoffWorkflow, SAVED_WORKFLOW_LINK_EVENT, WORKFLOW_HANDOFF_KEY } from "@/lib/workflow-handoff";
import WorkflowsPage from "./page";

vi.mock("framer-motion", async (importOriginal) => ({
  ...await importOriginal<typeof import("framer-motion")>(),
  Reorder: {
    Group: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Item: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  },
}));

const success = vi.fn();
const error = vi.fn();
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success, error }) }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));

const definition: Workflow = {
  id: "release-review", title: "Release review", description: "A reusable two-pass review", whenToUse: ["Before release"],
  steps: [
    { id: "first", promptId: "idea-wizard", note: "Capture initial findings." },
    { id: "repeat", promptId: "idea-wizard", note: "Verify the findings\nand preserve this newline." },
  ],
};
let downloads: Blob[];
const confirm = vi.fn();

function entries(): SavedWorkflow[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => !!key?.startsWith(SAVED_WORKFLOW_PREFIX))
    .map((key) => JSON.parse(localStorage.getItem(key)!));
}
function showLibrary() {
  fireEvent.click(screen.getByRole("button", { name: /^My workflows \(/ }));
  return within(screen.getByRole("region", { name: "Saved workflows" }));
}

describe("My workflows", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/workflows");
    vi.clearAllMocks();
    confirm.mockReturnValue(true);
    vi.stubGlobal("confirm", confirm);
    downloads = [];
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(blob: Blob) { downloads.push(blob); return "blob:workflow-download"; }
      static revokeObjectURL() {}
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("saves, renames, duplicates, downloads, and removes workflows while keeping session context out of storage", async () => {
    localStorage.setItem("jfp-workflow-draft", JSON.stringify({ ...definition, id: undefined }));
    render(<WorkflowsPage />);
    fireEvent.click(screen.getAllByText("Inputs and preview")[0]);
    fireEvent.change(screen.getByLabelText("Step 1 additional context"), { target: { value: "Private preparation notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Save to My workflows" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());
    const original = entries()[0];
    expect(original.workflow).toEqual(definition);
    expect(JSON.stringify(original)).not.toContain("Private preparation notes");

    fireEvent.change(screen.getByLabelText("Workflow title"), { target: { value: "My release review" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(getSavedWorkflow(original.id).workflow.title).toBe("My release review"));
    expect(entries()).toHaveLength(1);
    expect(getSavedWorkflow(original.id).workflow.id).toBe(definition.id);
    expect(getSavedWorkflow(original.id).workflow.steps).toEqual(definition.steps);

    let library = showLibrary();
    expect(library.getByRole("article", { name: "My release review" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Builder" }));
    expect(screen.getByLabelText("Step 1 additional context")).toHaveValue("Private preparation notes");
    library = showLibrary();
    fireEvent.click(within(library.getByRole("article", { name: "My release review" })).getByRole("button", { name: "Duplicate" }));
    await waitFor(() => expect(library.getByRole("article", { name: "Copy of My release review" })).toBeInTheDocument());
    expect(entries()).toHaveLength(2);
    const duplicate = entries().find((item) => item.id !== original.id)!;
    expect(duplicate.workflow.steps).toEqual(definition.steps);

    const copy = within(library.getByRole("article", { name: duplicate.workflow.title }));
    await waitFor(() => expect(copy.getByRole("button", { name: "Download editable JSON" })).toBeEnabled());
    fireEvent.click(copy.getByRole("button", { name: "Download editable JSON" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(JSON.parse(await downloads[0].text())).toEqual(duplicate.workflow);
    await waitFor(() => expect(copy.getByRole("button", { name: "Remove" })).toBeEnabled());
    confirm.mockReturnValue(false);
    fireEvent.click(copy.getByRole("button", { name: "Remove" }));
    expect(entries()).toHaveLength(2);
    confirm.mockReturnValue(true);
    fireEvent.click(copy.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(entries()).toHaveLength(1));
    expect(getSavedWorkflow(original.id).workflow.title).toBe("My release review");
    expect(error).not.toHaveBeenCalled();
  });

  it("guards draft replacement and clearing, then reopens saved steps and updates their stable entry", async () => {
    const saved = await saveWorkflow({ ...definition, steps: [...definition.steps, { id: "missing", promptId: "withdrawn-prompt", note: "Keep this handoff" }] });
    localStorage.setItem("jfp-workflow-draft", JSON.stringify({ title: "Unfinished scratch", description: "Keep my work", steps: [] }));
    render(<WorkflowsPage />);
    let library = showLibrary();
    confirm.mockReturnValue(false);
    fireEvent.click(library.getByRole("button", { name: "Open workflow" }));
    expect(screen.getByLabelText("Workflow title")).toHaveValue("Unfinished scratch");
    expect(library.getByRole("article", { name: definition.title })).toBeInTheDocument();

    confirm.mockReturnValue(true);
    fireEvent.click(library.getByRole("button", { name: "Open workflow" }));
    expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title);
    expect(screen.getByText("Steps (3)")).toBeInTheDocument();
    expect(screen.getByText("withdrawn-prompt")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Workflow description"), { target: { value: "Edited after reopening" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(getSavedWorkflow(saved.id).workflow.description).toBe("Edited after reopening"));
    expect(entries()).toHaveLength(1);
    expect(getSavedWorkflow(saved.id).workflow.steps).toEqual(saved.workflow.steps);

    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(screen.getByText("Steps (3)")).toBeInTheDocument();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(screen.getByText("Steps (0)")).toBeInTheDocument();
    expect(entries()).toHaveLength(1);
    library = showLibrary();
    fireEvent.click(library.getByRole("button", { name: "Open workflow" }));
    expect(screen.getByLabelText("Workflow description")).toHaveValue("Edited after reopening");
  });

  it("keeps in-progress edits when another tab changes the saved entry and recovers them with Save as copy", async () => {
    const saved = await saveWorkflow(definition);
    render(<WorkflowsPage />);
    fireEvent.click(showLibrary().getByRole("button", { name: "Open workflow" }));
    fireEvent.change(screen.getByLabelText("Workflow title"), { target: { value: "My unfinished version" } });
    const remote = { ...saved, revision: crypto.randomUUID(), workflow: { ...definition, title: "Another editor's version" } };
    act(() => {
      localStorage.setItem(SAVED_WORKFLOW_PREFIX + saved.id, JSON.stringify(remote));
      window.dispatchEvent(new StorageEvent("storage", { key: SAVED_WORKFLOW_PREFIX + saved.id }));
      window.dispatchEvent(new StorageEvent("storage", { key: "jfp-workflow-draft", newValue: JSON.stringify(remote.workflow) }));
    });
    expect(screen.getByLabelText("Workflow title")).toHaveValue("My unfinished version");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(screen.getByText(/This saved workflow changed or was removed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save as copy" }));
    await waitFor(() => expect(entries()).toHaveLength(2));
    expect(getSavedWorkflow(saved.id)).toEqual(remote);
    expect(entries().find((entry) => entry.id !== saved.id)?.workflow.title).toBe("My unfinished version");
    expect(screen.getByLabelText("Workflow title")).toHaveValue("My unfinished version");
  });

  it("protects a persisted draft on a saved link, then reopens the latest entry when the same result is chosen again", async () => {
    const entry = await saveWorkflow(definition);
    localStorage.setItem("jfp-workflow-draft", JSON.stringify({ ...definition, title: "Unfinished work" }));
    window.history.replaceState(null, "", `/es/workflows#saved=${entry.id}`);
    confirm.mockReturnValue(false);
    render(<WorkflowsPage />);
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Workflow title")).toHaveValue("Unfinished work");
    expect(entries()).toHaveLength(1);

    await act(() => saveWorkflow({ ...definition, title: "Latest saved review" }, { id: entry.id, revision: entry.revision }));
    expect(screen.getByLabelText("Workflow title")).toHaveValue("Unfinished work");
    confirm.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event(SAVED_WORKFLOW_LINK_EVENT)));
    expect(screen.getByLabelText("Workflow title")).toHaveValue("Latest saved review");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(entries()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  });

  it("opens back and forward saved links once per navigation even when both browser events fire", async () => {
    const first = await saveWorkflow(definition);
    const second = await saveWorkflow({ ...definition, title: "Second saved review" });
    window.history.replaceState(null, "", `/workflows#saved=${first.id}`);
    render(<WorkflowsPage />);
    await waitFor(() => expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title));
    expect(confirm).not.toHaveBeenCalled();
    for (const entry of [second, first]) {
      act(() => {
        window.history.replaceState(null, "", `/workflows#saved=${entry.id}`);
        window.dispatchEvent(new PopStateEvent("popstate"));
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      expect(screen.getByLabelText("Workflow title")).toHaveValue(entry.workflow.title);
    }
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(entries()).toHaveLength(2);
  });

  it("uses a new basket handoff even while a previous saved-workflow hash remains", async () => {
    const entry = await saveWorkflow(definition);
    window.history.replaceState(null, "", `/workflows#saved=${entry.id}`);
    render(<WorkflowsPage />);
    await waitFor(() => expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title));
    await act(() => handoffWorkflow({ ...definition, title: "New basket workflow" }, () => {}));
    expect(screen.getByLabelText("Workflow title")).toHaveValue("New basket workflow");
    expect(confirm).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).toBeNull();
    expect(entries()).toHaveLength(2);
    expect(getSavedWorkflow(entry.id).workflow).toEqual(definition);
  });

  it("reports a malformed saved link and clears the stale error when the link is removed", async () => {
    window.history.replaceState(null, "", "/workflows#saved=%ZZ");
    render(<WorkflowsPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("This saved workflow link is invalid");
    act(() => {
      window.history.replaceState(null, "", "/workflows");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(entries()).toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("can return to the previous valid link after an invalid hash without losing draft protection", async () => {
    const entry = await saveWorkflow(definition);
    window.history.replaceState(null, "", `/workflows#saved=${entry.id}`);
    render(<WorkflowsPage />);
    await waitFor(() => expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title));
    fireEvent.change(screen.getByLabelText("Workflow title"), { target: { value: "Unsaved edits" } });
    act(() => {
      window.history.replaceState(null, "", "/workflows#saved=%ZZ");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("This saved workflow link is invalid");
    confirm.mockReturnValue(false);
    act(() => {
      window.history.replaceState(null, "", `/workflows#saved=${entry.id}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Workflow title")).toHaveValue("Unsaved edits");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(entries()).toHaveLength(1);
  });

  it("keeps a draft when a linked entry is missing and retries after another tab restores it", async () => {
    const entry = await saveWorkflow(definition);
    const key = SAVED_WORKFLOW_PREFIX + entry.id;
    const stored = localStorage.getItem(key)!;
    localStorage.removeItem(key);
    localStorage.setItem("jfp-workflow-draft", JSON.stringify({ ...definition, title: "Keep this draft" }));
    window.history.replaceState(null, "", `/workflows#saved=${entry.id}`);
    render(<WorkflowsPage />);
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Workflow title")).toHaveValue("Keep this draft");
    expect(confirm).not.toHaveBeenCalled();
    act(() => {
      localStorage.setItem(key, stored);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry opening workflow" }));
    expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(entries()).toHaveLength(1);
  });

  it("shows a failed save, retains the editor, and allows retry without a false success", async () => {
    localStorage.setItem("jfp-workflow-draft", JSON.stringify(definition));
    render(<WorkflowsPage />);
    const setItem = window.localStorage.setItem.bind(window.localStorage);
    const fail = vi.spyOn(window.localStorage, "setItem").mockImplementation(function (key: string, value: string) {
      if (key.startsWith(SAVED_WORKFLOW_PREFIX)) throw new DOMException("Storage full", "QuotaExceededError");
      return setItem(key, value);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save to My workflows" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not save this workflow"));
    expect(success).not.toHaveBeenCalled();
    expect(entries()).toEqual([]);
    expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title);
    fail.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "Save to My workflows" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());
    expect(entries()).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

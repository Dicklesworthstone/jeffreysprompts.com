/**
 * Tests for WorkflowBuilder component.
 *
 * Covers: empty state, title/description inputs, add step search,
 * step rendering, remove step, export/copy, clear all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { WorkflowBuilder } from "./workflow-builder";
import { WorkflowDetails } from "./workflow-details";
import WorkflowPage from "@/app/[locale]/workflows/[id]/page";
import { RegistryProvider } from "@/contexts/registry-context";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { SAVED_WORKFLOW_PREFIX } from "@/lib/workflow-library";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("framer-motion", () => ({
  motion: {
    div: ({ children, ...props }: Record<string, unknown>) => {
      const { initial, animate, exit, transition, layout, ...rest } = props;
      return <div {...rest}>{children as React.ReactNode}</div>;
    },
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  Reorder: {
    Group: ({
      children,
      ...props
    }: {
      children: React.ReactNode;
      [key: string]: unknown;
    }) => {
      const { values, onReorder, ...rest } = props;
      return <div {...rest}>{children}</div>;
    },
    Item: ({
      children,
      ...props
    }: {
      children: React.ReactNode;
      [key: string]: unknown;
    }) => {
      const { value, ...rest } = props;
      return <div {...rest}>{children}</div>;
    },
  },
}));

const mockCopy = vi.fn().mockResolvedValue({ success: true });
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => mockCopy(...args),
  copyTextPromiseToClipboard: async (text: Promise<string>) => mockCopy(await text),
}));

const mockDownload = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/workflow-export", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/workflow-export")>(),
  downloadWorkflow: (...args: unknown[]) => mockDownload(...args),
}));

vi.mock("@jeffreysprompts/core/prompts/workflows", async (importOriginal) => ({
  ...await importOriginal<typeof import("@jeffreysprompts/core/prompts/workflows")>(),
  workflows: [{
    id: "review-template",
    title: "Review Template",
    description: "A repeatable review",
    steps: [
      { id: "review", promptId: "prompt-beta", note: "Review the draft" },
      { id: "improve", promptId: "prompt-alpha", note: "Apply the review findings" },
    ],
    whenToUse: ["Before releasing"],
  }],
}));

vi.mock("@/components/history/HistoryTracker", () => ({ HistoryTracker: () => null }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));

const mockSuccess = vi.fn();
const mockError = vi.fn();
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: mockSuccess, error: mockError }),
}));

// Provide a stable localStorage mock
let storedDraft: string | null = null;
vi.mock("@/hooks/useLocalStorage", () => ({
  useLocalStorage: (_key: string, defaultValue: unknown) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { useState, useCallback } = require("react");
    const [value, setValue] = useState(() => {
      if (storedDraft) {
        try {
          return JSON.parse(storedDraft);
        } catch {
          return defaultValue;
        }
      }
      return defaultValue;
    });

    const set = useCallback(
      (updater: unknown) => {
        setValue((prev: unknown) => {
          const next = typeof updater === "function" ? updater(prev) : updater;
          storedDraft = JSON.stringify(next);
          return next;
        });
      },
      [setValue]
    );

    const clear = useCallback(() => {
      storedDraft = null;
      setValue(defaultValue);
    }, [setValue, defaultValue]);

    return [value, set, clear];
  },
}));

vi.mock("@jeffreysprompts/core/prompts/registry", () => ({
  prompts: [
    {
      id: "prompt-alpha",
      title: "Alpha Prompt",
      description: "An alpha prompt for testing",
      category: "coding",
      tags: [],
      content: "test",
    },
    {
      id: "prompt-beta",
      title: "Beta Prompt",
      description: "A beta prompt for testing",
      category: "writing",
      tags: [],
      content: "test",
    },
  ],
  getPrompt: (id: string) => {
    const map: Record<string, unknown> = {
      "prompt-alpha": {
        id: "prompt-alpha",
        title: "Alpha Prompt",
        description: "An alpha prompt for testing",
        category: "coding",
      },
      "prompt-beta": {
        id: "prompt-beta",
        title: "Beta Prompt",
        description: "A beta prompt for testing",
        category: "writing",
      },
    };
    return map[id] ?? null;
  },
}));

vi.mock("@/lib/utils", () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("WorkflowBuilder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
    storedDraft = null;
    mockCopy.mockResolvedValue({ success: true });
    mockDownload.mockResolvedValue(undefined);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("renders empty state", () => {
    render(<WorkflowBuilder />);
    expect(screen.getByText("No steps yet. Add prompts to build your workflow.")).toBeInTheDocument();
  });

  it("starts a shared workflow draft with repeated steps and leaves the source untouched when edited or cleared", () => {
    const initial: Workflow = {
      id: "shared-review", title: "Shared review", description: "A two-pass review", whenToUse: ["Before release"],
      steps: [
        { id: "first", promptId: "prompt-alpha", note: "Initial review" },
        { id: "second", promptId: "prompt-alpha", note: "Verify the fixes" },
      ],
    };
    const { unmount } = render(<WorkflowBuilder initialWorkflow={initial} draftStorageKey="shared-review-draft" />);
    expect(screen.getByPlaceholderText("Workflow title...")).toHaveValue("Shared review");
    expect(screen.getByText("Steps (2)")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Workflow title..."), { target: { value: "My edited review" } });
    expect(initial.title).toBe("Shared review");
    expect(initial.steps.map((step) => step.note)).toEqual(["Initial review", "Verify the fixes"]);
    fireEvent.click(screen.getByText("Clear all"));
    expect(screen.getByText("Steps (0)")).toBeInTheDocument();
    unmount();
    render(<WorkflowBuilder initialWorkflow={initial} draftStorageKey="shared-review-draft" />);
    expect(screen.getByText("Steps (0)")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Workflow title...")).toHaveValue("");
  });

  it("restores a saved custom draft before using its shared workflow seed", () => {
    storedDraft = JSON.stringify({ title: "My saved draft", description: "Keep my edits", steps: [] });
    render(<WorkflowBuilder draftStorageKey="shared-review-draft" initialWorkflow={{
      id: "shared-review", title: "Original shared title", description: "Original", whenToUse: [],
      steps: [{ id: "first", promptId: "prompt-alpha", note: "Review" }],
    }} />);
    expect(screen.getByPlaceholderText("Workflow title...")).toHaveValue("My saved draft");
    expect(screen.getByText("Steps (0)")).toBeInTheDocument();
  });

  it("has title input", () => {
    render(<WorkflowBuilder />);
    expect(screen.getByPlaceholderText("Workflow title...")).toBeInTheDocument();
  });

  it("has description textarea", () => {
    render(<WorkflowBuilder />);
    expect(
      screen.getByPlaceholderText("Describe what this workflow accomplishes...")
    ).toBeInTheDocument();
  });

  it("shows step count", () => {
    render(<WorkflowBuilder />);
    expect(screen.getByText("Steps (0)")).toBeInTheDocument();
  });

  it("has Add Step button", () => {
    render(<WorkflowBuilder />);
    expect(screen.getByText("Add Step")).toBeInTheDocument();
  });

  it("shows search input when Add Step clicked", () => {
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    expect(screen.getByPlaceholderText("Search prompts...")).toBeInTheDocument();
  });

  it("shows search results when typing", () => {
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "alpha" },
    });
    expect(screen.getByText("Alpha Prompt")).toBeInTheDocument();
  });

  it("adds step when search result clicked", () => {
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "alpha" },
    });
    // Click the search result (it shows prompt title)
    fireEvent.click(screen.getByText("Alpha Prompt"));
    // Step should now appear and count updates
    expect(screen.getByText("Steps (1)")).toBeInTheDocument();
  });

  it("shows Copy as Markdown button when steps exist", () => {
    render(<WorkflowBuilder />);
    // Add a step
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "alpha" },
    });
    fireEvent.click(screen.getByText("Alpha Prompt"));
    expect(screen.getByText("Copy as Markdown")).toBeInTheDocument();
  });

  it("shows Clear all button when steps exist", () => {
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "beta" },
    });
    fireEvent.click(screen.getByText("Beta Prompt"));
    expect(screen.getByText("Clear all")).toBeInTheDocument();
  });

  it("clears steps on Clear all click", () => {
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "alpha" },
    });
    fireEvent.click(screen.getByText("Alpha Prompt"));
    expect(screen.getByText("Steps (1)")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Clear all"));
    expect(screen.getByText("Steps (0)")).toBeInTheDocument();
  });

  it("copies markdown on export", async () => {
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "alpha" },
    });
    fireEvent.click(screen.getByText("Alpha Prompt"));
    fireEvent.click(screen.getByText("Copy as Markdown"));

    await waitFor(() => {
      expect(mockCopy).toHaveBeenCalledWith(expect.stringContaining("### Step 1: Alpha Prompt"));
      expect(mockSuccess).toHaveBeenCalledWith(
        "Copied workflow",
        expect.stringContaining("1 steps")
      );
    });
  });

  it("shows error toast on copy failure", async () => {
    mockCopy.mockResolvedValue({ success: false });
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByText("Add Step"));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), {
      target: { value: "alpha" },
    });
    fireEvent.click(screen.getByText("Alpha Prompt"));
    fireEvent.click(screen.getByText("Copy as Markdown"));

    await waitFor(() => {
      expect(mockError).toHaveBeenCalledWith(
        "Failed to copy",
        "Please try copying manually"
      );
    });
  });

  it("updates title when typing", () => {
    render(<WorkflowBuilder />);
    const titleInput = screen.getByPlaceholderText("Workflow title...");
    fireEvent.change(titleInput, { target: { value: "My Workflow" } });
    expect(titleInput).toHaveValue("My Workflow");
  });

  it("edits and compiles shared prompt snapshots missing from the browser catalog without persisting them", async () => {
    const shared: Prompt = {
      id: "authorized-shared-prompt", title: "Shared Project Review", description: "A newly shared prompt",
      category: "testing", tags: ["review"], author: "Test", version: "1.0.0", created: "2026-01-01",
      content: "Review the authorized snapshot for {{PROJECT}}.",
      variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
    };
    const seed: Workflow = {
      id: "new-shared-workflow", title: "New shared workflow", description: "A workflow from a share", whenToUse: [],
      steps: [{ id: "review", promptId: shared.id, note: "Retain the review findings" }],
    };
    const key = "jfp-shared-workflow-draft:new-shared-workflow";
    const additionalPrompts = new Map([[shared.id, shared]]);
    render(<WorkflowBuilder initialWorkflow={seed} draftStorageKey={key} additionalPrompts={additionalPrompts} />);
    expect(screen.getByText(shared.title)).toBeInTheDocument();
    expect(screen.queryByText("Unavailable in this catalog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Project" }), { target: { value: "First private project" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Step" }));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), { target: { value: "shared project" } });
    fireEvent.click(screen.getByRole("button", { name: shared.title + " " + shared.description }));
    expect(screen.getByText("Steps (2)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Step 2 Project" }), { target: { value: "Second private project" } });
    expect(screen.getByLabelText("Prepared prompt for step 1")).toHaveTextContent("Review the authorized snapshot for First private project.");
    expect(screen.getByLabelText("Prepared prompt for step 2")).toHaveTextContent("Review the authorized snapshot for Second private project.");

    fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    expect(mockCopy.mock.calls[0][0]).toContain("Review the authorized snapshot for First private project.");
    expect(mockCopy.mock.calls[0][0]).toContain("Review the authorized snapshot for Second private project.");
    expect(mockCopy.mock.calls[0][0]).toContain("Retain the review findings");
    await waitFor(() => expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download SKILL.md" }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledOnce());
    expect(mockDownload.mock.calls[0][2].get(shared.id)).toEqual(shared);
    expect(mockDownload.mock.calls[0][3]).toMatchObject({
      steps: { review: { variables: { PROJECT: "First private project" } } },
    });
    const saved = storedDraft!;
    expect(JSON.parse(saved).steps).toHaveLength(2);
    expect(saved).not.toContain(shared.content);
    expect(saved).not.toContain("First private project");
    expect(saved).not.toContain("Second private project");
    expect(additionalPrompts.size).toBe(1);
    expect(additionalPrompts.get(shared.id)).toBe(shared);
    fireEvent.click(screen.getByRole("button", { name: "Save to My workflows" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument());
    const savedKey = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .find((item) => item?.startsWith(SAVED_WORKFLOW_PREFIX));
    const savedWorkflow = localStorage.getItem(savedKey!)!;
    expect(JSON.parse(savedWorkflow).workflow.steps).toHaveLength(2);
    expect(savedWorkflow).not.toContain(shared.content);
    expect(savedWorkflow).not.toContain("First private project");
    expect(savedWorkflow).not.toContain("Second private project");
    expect(mockError).not.toHaveBeenCalled();
  });

  it("uses explicit shared snapshots ahead of same-ID catalog entries without changing the registry", async () => {
    const snapshot: Prompt = {
      id: "prompt-alpha", title: "Shared Alpha Revision", description: "The authorized shared revision",
      category: "testing", tags: ["shared"], author: "Test", version: "2.0.0", created: "2026-01-01",
      content: "Shared revision for {{PROJECT}}.",
      variables: [{ name: "PROJECT", label: "Shared project", type: "text", required: true }],
    };
    const seed: Workflow = {
      id: "shared-override", title: "Shared override", description: "Use the supplied revision", whenToUse: [],
      steps: [{ id: "review", promptId: snapshot.id, note: "" }],
    };
    const key = "jfp-shared-workflow-draft:shared-override";
    const additionalPrompts = new Map([[snapshot.id, snapshot]]);
    const view = render(<WorkflowBuilder initialWorkflow={seed} draftStorageKey={key} additionalPrompts={additionalPrompts} />);
    expect(screen.getByText(snapshot.title)).toBeInTheDocument();
    expect(screen.queryByText("Alpha Prompt")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add Step" }));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), { target: { value: "alpha" } });
    expect(screen.getAllByRole("button", { name: snapshot.title + " " + snapshot.description })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Alpha Prompt An alpha prompt for testing" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), { target: { value: "beta" } });
    expect(screen.getByRole("button", { name: "Beta Prompt A beta prompt for testing" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Shared project" }), { target: { value: "Updated project" } });
    fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    expect(mockCopy.mock.calls[0][0]).toContain("Shared revision for Updated project.");

    view.rerender(<WorkflowBuilder initialWorkflow={seed} draftStorageKey={key} />);
    expect(screen.getByText("Alpha Prompt")).toBeInTheDocument();
    expect(screen.queryByText(snapshot.title)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Prepared prompt for step 1")).toHaveTextContent("test");
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), { target: { value: "alpha" } });
    expect(screen.getByRole("button", { name: "Alpha Prompt An alpha prompt for testing" })).toBeInTheDocument();
    expect(additionalPrompts.get(snapshot.id)).toBe(snapshot);
  });

  it("loads a curated template with its ordered steps, handoff notes, and usage guidance", async () => {
    const onExport = vi.fn();
    render(<WorkflowBuilder onExport={onExport} />);
    fireEvent.change(screen.getByLabelText("Start from a template"), {
      target: { value: "review-template" },
    });
    expect(screen.getByPlaceholderText("Workflow title...")).toHaveValue("Review Template");
    expect(screen.getByText("Steps (2)")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Download SKILL.md"));
    await waitFor(() => expect(mockDownload).toHaveBeenCalled());
    expect(mockDownload).toHaveBeenCalledWith(expect.objectContaining({
      title: "Review Template",
      steps: [
        { id: "review", promptId: "prompt-beta", note: "Review the draft" },
        { id: "improve", promptId: "prompt-alpha", note: "Apply the review findings" },
      ],
      whenToUse: ["Before releasing"],
    }), "skill", expect.any(Map), { steps: {} });
    await waitFor(() => expect(onExport).toHaveBeenCalled());
  });

  it("preserves the existing draft when template replacement is canceled", () => {
    // happy-dom does not implement native confirmation dialogs.
    const previousConfirm = Object.getOwnPropertyDescriptor(window, "confirm");
    const confirm = vi.fn().mockReturnValue(false);
    Object.defineProperty(window, "confirm", { configurable: true, value: confirm });
    try {
      render(<WorkflowBuilder />);
      fireEvent.change(screen.getByPlaceholderText("Workflow title..."), {
        target: { value: "Keep my draft" },
      });
      fireEvent.change(screen.getByLabelText("Start from a template"), {
        target: { value: "review-template" },
      });
      expect(confirm).toHaveBeenCalledOnce();
      expect(screen.getByPlaceholderText("Workflow title...")).toHaveValue("Keep my draft");
      expect(screen.getByText("Steps (0)")).toBeInTheDocument();
    } finally {
      if (previousConfirm) Object.defineProperty(window, "confirm", previousConfirm);
      else Reflect.deleteProperty(window, "confirm");
    }
  });

  it("downloads markdown with the edited workflow metadata", async () => {
    render(<WorkflowBuilder />);
    fireEvent.change(screen.getByLabelText("Start from a template"), {
      target: { value: "review-template" },
    });
    fireEvent.change(screen.getByPlaceholderText("Workflow title..."), {
      target: { value: "My Review" },
    });
    fireEvent.click(screen.getByText("Download Markdown"));
    await waitFor(() => {
      expect(mockDownload).toHaveBeenCalledWith(
        expect.objectContaining({ id: "my-review", title: "My Review" }),
        "md", expect.any(Map), { steps: {} }
      );
      expect(mockSuccess).toHaveBeenCalledWith("Workflow downloaded", "Markdown is ready to use");
    });
  });

  it("reports export failure and lets the user retry", async () => {
    mockDownload.mockRejectedValueOnce(new Error("Some workflow prompts are unavailable"));
    render(<WorkflowBuilder />);
    fireEvent.change(screen.getByLabelText("Start from a template"), {
      target: { value: "review-template" },
    });
    fireEvent.click(screen.getByText("Download SKILL.md"));
    await waitFor(() => {
      expect(mockError).toHaveBeenCalledWith("Export failed", "Some workflow prompts are unavailable");
      expect(screen.getByText("Download SKILL.md")).not.toBeDisabled();
    });
    fireEvent.click(screen.getByText("Download SKILL.md"));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledTimes(2));
  });

  it("keeps unavailable draft steps and notes visible until explicitly removed", () => {
    storedDraft = JSON.stringify({
      title: "Saved workflow", description: "Keep my work",
      steps: [
        { id: "missing", promptId: "not-in-catalog", note: "Keep this handoff" },
        { id: "known", promptId: "prompt-alpha", note: "Continue here" },
      ],
    });
    render(<WorkflowBuilder />);
    expect(screen.getByText("not-in-catalog")).toBeInTheDocument();
    expect(screen.getByText("Unavailable in this catalog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeDisabled();
    fireEvent.click(screen.getAllByText("Handoff note")[0]);
    expect(screen.getByLabelText("Handoff note for step 1")).toHaveValue("Keep this handoff");
    expect(JSON.parse(storedDraft!).steps).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Remove step 1: not-in-catalog" }));
    expect(screen.queryByText("not-in-catalog")).not.toBeInTheDocument();
    expect(screen.getByText("Steps (1)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeEnabled();
  });

  it("refreshes draft steps, search, copy and downloads from the same live catalog", async () => {
    const fresh: Prompt = {
      id: "live-workflow-prompt", title: "Live Workflow Prompt", description: "Fresh catalog template",
      category: "testing", tags: ["fresh"], author: "Jeffrey Emanuel", version: "2.0.0",
      created: "2026-01-01", content: "A newly published template to review {{PROJECT}}.",
    };
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => { resolve = done; });
    const fetch = vi.fn().mockReturnValue(response);
    vi.stubGlobal("fetch", fetch);
    storedDraft = JSON.stringify({
      title: "Live workflow", description: "From a saved draft",
      steps: [{ id: "first", promptId: fresh.id, note: "Preserve this note" }],
    });
    render(<RegistryProvider><WorkflowBuilder /></RegistryProvider>);
    expect(screen.getByText("Unavailable in this catalog")).toBeInTheDocument();

    await act(async () => { resolve(Response.json({
      schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [fresh], meta: { promptCount: 1 },
    })); });
    await waitFor(() => expect(screen.getByText(fresh.title)).toBeInTheDocument());
    expect(screen.queryByText("Unavailable in this catalog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add Step" }));
    fireEvent.change(screen.getByPlaceholderText("Search prompts..."), { target: { value: "Live" } });
    fireEvent.click(screen.getByRole("button", { name: `${fresh.title} ${fresh.description}` }));
    expect(screen.getByText("Steps (2)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const copied = mockCopy.mock.calls[0][0] as string;
    expect(copied).toContain("### Step 1: Live Workflow Prompt");
    expect(copied).toContain("### Step 2: Live Workflow Prompt");
    expect(copied.split(fresh.content)).toHaveLength(3);
    expect(copied).toContain("Preserve this note");

    await waitFor(() => expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download SKILL.md" }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledOnce());
    expect(mockDownload.mock.calls[0][2].get(fresh.id)).toEqual(fresh);
    expect(fetch).toHaveBeenCalledOnce();
    expect(mockError).not.toHaveBeenCalled();
  });

  it("round-trips editable JSON with repeated prompts, unresolved references, edited notes, and the original ID", async () => {
    const definition = {
      id: "stable-id", title: "Different display title", description: "", whenToUse: ["Before release"],
      steps: [
        { id: "one", promptId: "prompt-alpha", note: "First visit" },
        { id: "two", promptId: "offline-prompt", note: "Keep this handoff" },
        { id: "three", promptId: "prompt-alpha", note: "Second visit" },
      ],
    };
    const confirm = vi.fn().mockReturnValue(false);
    vi.stubGlobal("confirm", confirm);
    const downloads: Blob[] = [];
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(blob: Blob) { downloads.push(blob); return "blob:workflow-test"; }
      static revokeObjectURL() {}
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const real = await vi.importActual<typeof import("@/lib/workflow-export")>("@/lib/workflow-export");
    mockDownload.mockImplementationOnce(real.downloadWorkflow);
    const pickFile = (file: File) => fireEvent.change(screen.getByLabelText("Choose workflow JSON file"), {
      target: { files: [file] },
    });
    const asFile = (data: unknown) => new File([JSON.stringify(data)], "example.json", { type: "application/json" });
    try {
      render(<WorkflowBuilder />);
      fireEvent.change(screen.getByLabelText("Workflow title"), { target: { value: "My existing draft" } });
      pickFile(asFile({ ...definition, steps: [definition.steps[0], definition.steps[0]] }));
      await waitFor(() => expect(mockError).toHaveBeenCalledWith("Import failed", expect.stringContaining("unique")));
      expect(confirm).not.toHaveBeenCalled();
      pickFile(asFile(definition));
      await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      expect(screen.getByLabelText("Workflow title")).toHaveValue("My existing draft");
      confirm.mockReturnValue(true);
      pickFile(asFile(definition));
      await waitFor(() => expect(screen.getByText("Steps (3)")).toBeInTheDocument());
      expect(screen.getByRole("button", { name: "Download Markdown" })).toBeDisabled();
      fireEvent.click(screen.getAllByText("Handoff note")[1]);
      fireEvent.change(screen.getByLabelText("Handoff note for step 2"), { target: { value: "Edited while offline" } });
      fireEvent.click(screen.getByRole("button", { name: "Download editable JSON" }));
      await waitFor(() => expect(downloads).toHaveLength(1));
      const expected = { ...definition, steps: definition.steps.map((step, index) =>
        index === 1 ? { ...step, note: "Edited while offline" } : step) };
      expect(JSON.parse(await downloads[0].text())).toEqual(expected);
      fireEvent.click(screen.getByText("Clear all"));
      pickFile(new File(downloads, "stable-id.workflow.json"));
      await waitFor(() => expect(JSON.parse(storedDraft!)).toEqual(expected));
      expect(screen.getByLabelText("Workflow title")).toHaveValue(definition.title);
    } finally {
      click.mockRestore();
    }
  });

  it("shows incomplete curated workflows without copying partial content", async () => {
    const workflow = {
      id: "incomplete", title: "Incomplete workflow", description: "Missing a member", whenToUse: [],
      steps: [{ id: "missing", promptId: "not-in-catalog", note: "Important step" }],
    };
    render(<WorkflowDetails workflow={workflow} />);
    expect(screen.getByText("not-in-catalog — Unavailable in this catalog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeDisabled();
    expect(mockCopy).not.toHaveBeenCalled();
  });

  it("loads refreshed workflow templates and details without discarding an adopted draft on withdrawal", async () => {
    const prompt: Prompt = {
      id: "live-template-prompt", title: "Live Template Prompt", description: "Fresh catalog template",
      category: "testing", tags: ["fresh"], author: "Jeffrey Emanuel", version: "2.0.0",
      created: "2026-01-01", content: "Review this current prompt body from the refreshed catalog.",
    };
    const workflow = {
      id: "live-template", title: "Fresh Review Template", description: "New instructions",
      steps: [
        { id: "review", promptId: prompt.id, note: "Review the draft" },
        { id: "repeat", promptId: prompt.id, note: "Repeat after applying the findings" },
      ],
      whenToUse: ["Before a release"],
    };
    const catalog = (includeWorkflow: boolean) => Response.json({
      schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [prompt], bundles: [], workflows: includeWorkflow ? [workflow] : [],
      meta: { promptCount: 1, bundleCount: 0, workflowCount: includeWorkflow ? 1 : 0 },
    });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(catalog(true))
      .mockResolvedValueOnce(catalog(false)));

    const page = await WorkflowPage({ params: Promise.resolve({ locale: "en", id: workflow.id }) });
    render(
      <RegistryProvider>
        <section aria-label="Workflow editor"><WorkflowBuilder /></section>
        <section aria-label="Workflow detail">{page}</section>
      </RegistryProvider>
    );
    const editor = within(screen.getByRole("region", { name: "Workflow editor" }));
    const detail = within(screen.getByRole("region", { name: "Workflow detail" }));
    await waitFor(() => expect(detail.getByRole("heading", { level: 1 })).toHaveTextContent(workflow.title));
    fireEvent.change(editor.getByLabelText("Start from a template"), { target: { value: workflow.id } });
    expect(editor.getByLabelText("Workflow title")).toHaveValue(workflow.title);
    expect(JSON.parse(storedDraft!).steps).toEqual(workflow.steps);

    fireEvent.click(detail.getByRole("button", { name: "Download Markdown" }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledOnce());
    expect(mockDownload.mock.calls[0][0]).toEqual(workflow);
    expect(mockDownload.mock.calls[0][2].get(prompt.id)).toEqual(prompt);

    act(() => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(detail.getByRole("status")).toHaveTextContent("unavailable in the current catalog"));
    expect(editor.queryByLabelText("Start from a template")).not.toBeInTheDocument();
    expect(editor.getByLabelText("Workflow title")).toHaveValue(workflow.title);
    expect(JSON.parse(storedDraft!).steps).toEqual(workflow.steps);
    expect(editor.getByRole("button", { name: "Download editable JSON" })).toBeEnabled();
  });

  it("compiles repeated steps independently for previews, copy and downloads while JSON stays reusable", async () => {
    const prompt: Prompt = {
      id: "prepared-review-prompt", title: "Prepared Review Prompt", description: "A parameterized review",
      category: "testing", tags: ["testing"], author: "Test", version: "1.0.0", created: "2026-01-01",
      content: "Review {{PROJECT}} in {{STYLE}} mode. Optional: {{OPTIONAL}}.",
      variables: [
        { name: "PROJECT", label: "Project", type: "text", required: true },
        { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
        { name: "OPTIONAL", label: "Optional note", type: "text", default: "authored note" },
      ],
    };
    const workflow = {
      id: "prepared-review", title: "Prepared Review", description: "Two independent review passes", whenToUse: [],
      steps: [
        { id: "first", promptId: prompt.id, note: "First pass" },
        { id: "second", promptId: prompt.id, note: "Recheck the findings" },
      ],
    };
    storedDraft = JSON.stringify(workflow);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      schemaVersion: 1, version: "1.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [prompt], bundles: [], workflows: [workflow],
      meta: { promptCount: 1, bundleCount: 0, workflowCount: 1 },
    })));
    const downloads: Blob[] = [];
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(blob: Blob) { downloads.push(blob); return "blob:prepared-workflow"; }
      static revokeObjectURL() {}
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const real = await vi.importActual<typeof import("@/lib/workflow-export")>("@/lib/workflow-export");
    mockDownload.mockImplementation(real.downloadWorkflow);
    try {
      render(<RegistryProvider><WorkflowBuilder /></RegistryProvider>);
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toBeInTheDocument());
      expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled();

      const literal = "Atlas $& ${raw} `code`";
      fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Project" }), { target: { value: literal } });
      fireEvent.change(screen.getByRole("combobox", { name: "Step 1 Style" }), { target: { value: "full" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Optional note" }), { target: { value: "" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Step 1 additional context" }), { target: { value: "First pass context {{LITERAL}}" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Step 2 Project" }), { target: { value: "Second project" } });

      const firstPreview = screen.getByLabelText("Prepared prompt for step 1").textContent!;
      const secondPreview = screen.getByLabelText("Prepared prompt for step 2").textContent!;
      expect(firstPreview).toContain("Review " + literal + " in full mode. Optional: .");
      expect(firstPreview).toContain("First pass context {{LITERAL}}");
      expect(secondPreview).toBe("Review Second project in brief mode. Optional: authored note.");
      expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
      await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
      const copied = mockCopy.mock.calls[0][0] as string;
      expect(copied).toContain(firstPreview);
      expect(copied).toContain(secondPreview);
      expect(copied.indexOf(firstPreview)).toBeLessThan(copied.indexOf(secondPreview));
      expect(copied).toContain("Recheck the findings");

      await waitFor(() => expect(screen.getByRole("button", { name: "Download Markdown" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Download Markdown" }));
      await waitFor(() => expect(downloads).toHaveLength(1));
      expect(await downloads[0].text()).toBe(copied);
      await waitFor(() => expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Download SKILL.md" }));
      await waitFor(() => expect(downloads).toHaveLength(2));
      const skill = await downloads[1].text();
      expect(skill).toContain(firstPreview);
      expect(skill).toContain(secondPreview);

      await waitFor(() => expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Download editable JSON" }));
      await waitFor(() => expect(downloads).toHaveLength(3));
      expect(JSON.parse(await downloads[2].text())).toEqual(workflow);
      expect(JSON.parse(storedDraft!)).toEqual(workflow);
    } finally {
      click.mockRestore();
    }
  });

  it("keeps curated file inputs and context current, cancels reads on reset and blocks oversized prepared exports", async () => {
    const prompt: Prompt = {
      id: "file-review-prompt", title: "File Review Prompt", description: "Review source files",
      category: "testing", tags: ["testing"], author: "Test", version: "1.0.0", created: "2026-01-01",
      content: "Review {{TARGET}}:\n{{SOURCE}}",
      variables: [{ name: "SOURCE", label: "Source code", type: "file", required: true }],
    };
    const workflow = {
      id: "file-review", title: "File Review", description: "Prepared source review", whenToUse: [],
      steps: [{ id: "review", promptId: prompt.id, note: "Record the findings" }],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      schemaVersion: 1, version: "1.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [prompt], bundles: [], workflows: [workflow],
      meta: { promptCount: 1, bundleCount: 0, workflowCount: 1 },
    })));
    render(<RegistryProvider><WorkflowDetails workflowId={workflow.id} showOverview /></RegistryProvider>);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Step 1 Source code" })).toBeInTheDocument());
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Target" }), { target: { value: "Current file" } });
    const source = screen.getByRole("textbox", { name: "Step 1 Source code" });
    fireEvent.change(source, { target: { value: "Earlier source" } });
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeEnabled();

    const file = new File(["const café = '🚀';"], "main.ts");
    const bytes = await file.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(document.getElementById(source.id + "-file")!, { target: { files: [file] } });
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 additional context" }), { target: { value: "Edited during the file read." } });
    await act(async () => finish(bytes));
    expect(source).toHaveValue("const café = '🚀';");
    expect(screen.getByRole("textbox", { name: "Step 1 additional context" })).toHaveValue("Edited during the file read.");
    fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    expect(mockCopy.mock.calls[0][0]).toContain("Review Current file:\nconst café = '🚀';");
    expect(mockCopy.mock.calls[0][0]).toContain("Edited during the file read.");

    const context = screen.getByRole("textbox", { name: "Step 1 additional context" });
    const previous = new File(["Old workflow context"], "old.txt");
    const previousBytes = await previous.arrayBuffer();
    let finishPrevious!: (value: ArrayBuffer) => void;
    vi.spyOn(previous, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finishPrevious = resolve; }));
    fireEvent.change(document.getElementById(context.id + "-file")!, { target: { files: [previous] } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Reset filled values" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Reset filled values" }));
    await act(async () => finishPrevious(previousBytes));
    expect(screen.getByRole("textbox", { name: "Step 1 additional context" })).toHaveValue("");
    expect(screen.getByRole("textbox", { name: "Step 1 Source code" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    expect(mockCopy).toHaveBeenCalledOnce();

    const large = "x".repeat(130 * 1024);
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Source code" }), { target: { value: large } });
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 additional context" }), { target: { value: large } });
    expect(screen.getByRole("alert")).toHaveTextContent("256");
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download SKILL.md" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "Step 1 Source code" })).toHaveValue(large);
  });

  it("shares repeated steps and handoff notes without session context, and manages the same link after reopening", async () => {
    const workflow = {
      id: "review-repeat", title: "Review Repeat", description: "Review twice", whenToUse: [],
      steps: [
        { id: "first", promptId: "prompt-alpha", note: "Start the review" },
        { id: "again", promptId: "prompt-alpha", note: "Recheck the revised work" },
      ],
    };
    storedDraft = JSON.stringify(workflow);
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ linkCode: "workflow-first", url: "https://jeffreysprompts.com/share/workflow-first", contentId: "snapshot-one", expiresAt: null }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkflowBuilder />);
    fireEvent.change(screen.getByLabelText("Step 1 additional context"), { target: { value: "PRIVATE_SESSION_CONTEXT" } });
    fireEvent.click(screen.getByRole("button", { name: "Share Workflow" }));
    const dialog = within(screen.getByRole("dialog", { name: "Share Workflow" }));
    fireEvent.click(dialog.getByRole("switch", { name: "Password protection" }));
    fireEvent.change(dialog.getByPlaceholderText("Enter a password"), { target: { value: "team-password" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create Share Link" }));
    await screen.findByDisplayValue("https://jeffreysprompts.com/share/workflow-first");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      contentType: "workflow", contentId: "review-repeat", workflow, password: "team-password", expiresIn: null,
    });
    expect(fetch.mock.calls[0][1].body).not.toContain("PRIVATE_SESSION_CONTEXT");
    fireEvent.click(dialog.getByText("Close", { selector: "button" }));
    fireEvent.click(screen.getByRole("button", { name: "Share Workflow" }));
    expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/workflow-first")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Revoke Link" }));
    await screen.findByRole("button", { name: "Create Share Link" });
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/share/workflow-first", expect.objectContaining({ method: "DELETE" }));
    expect(screen.queryByDisplayValue("https://jeffreysprompts.com/share/workflow-first")).not.toBeInTheDocument();
  });

  it("keeps the current workflow link when an earlier definition finishes sharing late", async () => {
    storedDraft = JSON.stringify({
      id: "first-draft", title: "First Draft", description: "First version", whenToUse: [],
      steps: [{ id: "first", promptId: "prompt-alpha", note: "Review" }],
    });
    let finishEarlier!: (response: Response) => void;
    const earlier = new Promise<Response>((resolve) => { finishEarlier = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(earlier).mockResolvedValueOnce(Response.json({
      linkCode: "new-workflow", url: "https://jeffreysprompts.com/share/new-workflow", contentId: "snapshot-new", expiresAt: null,
    }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkflowBuilder />);
    fireEvent.click(screen.getByRole("button", { name: "Share Workflow" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));
    fireEvent.click(screen.getByText("Close", { selector: "button" }));
    fireEvent.change(screen.getByPlaceholderText("Workflow title..."), { target: { value: "New Draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Share Workflow" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));
    await screen.findByDisplayValue("https://jeffreysprompts.com/share/new-workflow");
    await act(async () => finishEarlier(Response.json({
      linkCode: "old-workflow", url: "https://jeffreysprompts.com/share/old-workflow", contentId: "snapshot-old", expiresAt: null,
    })));
    expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/new-workflow")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("https://jeffreysprompts.com/share/old-workflow")).not.toBeInTheDocument();
    expect(JSON.parse(fetch.mock.calls[0][1].body).workflow.title).toBe("First Draft");
    expect(JSON.parse(fetch.mock.calls[1][1].body).workflow.title).toBe("New Draft");
  });

  it("allows sharing a reusable workflow before its required session inputs are filled", async () => {
    const prompt: Prompt = {
      id: "required-share", title: "Required share", description: "Fill before running", category: "testing",
      tags: ["testing"], author: "Test", version: "1.0.0", created: "2026-01-01", content: "Review {{PROJECT}} carefully.",
      variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
    };
    storedDraft = JSON.stringify({
      title: "Reusable review", description: "A team template", whenToUse: [],
      steps: [{ id: "first", promptId: prompt.id, note: "Fill in your own project" }],
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      schemaVersion: 1, version: "1.0.0", generatedAt: "2026-01-01T00:00:00.000Z", prompts: [prompt],
      meta: { promptCount: 1 },
    })));
    render(<RegistryProvider><WorkflowBuilder /></RegistryProvider>);
    await waitFor(() => expect(screen.getByLabelText("Step 1 Project")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Share Workflow" })).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText("Workflow title..."), { target: { value: "x".repeat(201) } });
    expect(screen.getByRole("button", { name: "Share Workflow" })).toBeDisabled();
    expect(screen.getByText(/Before saving or sharing:/)).toBeInTheDocument();
  });

  it("does not share a workflow containing unavailable prompts", () => {
    storedDraft = JSON.stringify({
      title: "Unavailable review", description: "Keep this definition", whenToUse: [],
      steps: [{ id: "first", promptId: "withdrawn-prompt", note: "Keep this note" }],
    });
    render(<WorkflowBuilder />);
    expect(screen.getByRole("button", { name: "Share Workflow" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled();
  });

});

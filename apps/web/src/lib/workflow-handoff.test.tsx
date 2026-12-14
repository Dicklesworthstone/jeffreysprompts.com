import { useEffect, useState } from "react";
import { renderToString } from "react-dom/server";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prompts as embeddedPrompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { BasketProvider } from "@/contexts/basket-context";
import { RegistryProvider } from "@/contexts/registry-context";
import { BasketSidebar } from "@/components/BasketSidebar";
import { BundleDetails } from "@/components/BundleDetails";
import WorkflowsPage from "@/app/[locale]/workflows/page";
import { getSavedWorkflow, SAVED_WORKFLOW_PREFIX, type SavedWorkflow } from "./workflow-library";
import { finishWorkflowHandoff, handoffWorkflow, readWorkflowHandoff, workflowFromSelection, WORKFLOW_HANDOFF_EVENT, WORKFLOW_HANDOFF_KEY } from "./workflow-handoff";

vi.mock("framer-motion", async (importOriginal) => ({
  ...await importOriginal<typeof import("framer-motion")>(),
  Reorder: {
    Group: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Item: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  },
}));
const push = vi.fn();
const toast = vi.fn();
const success = vi.fn();
const error = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ toast, success, error }) }));
vi.mock("@/components/history/HistoryTracker", () => ({ HistoryTracker: () => null }));
vi.mock("@/components/reporting/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/reviews", () => ({ ReviewList: () => null }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));

const review: Prompt = {
  ...embeddedPrompts[0], id: "handoff-review", title: "Review the release",
  content: "Review {{PROJECT}} carefully.",
  variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
};
const plan: Prompt = { ...review, id: "handoff-plan", title: "Plan the release", content: "Plan {{PROJECT}} carefully." };
const promptsMap = new Map([[review.id, review], [plan.id, plan]]);
const bundle: Bundle = {
  id: "handoff-bundle", title: "My three-pass release", description: "Review, plan, and review again.",
  author: "A curator", version: "1.0.0", updatedAt: "2026-01-01",
  promptIds: [review.id, plan.id, review.id],
  workflow: "Keep the first findings.\nPlan the changes, then revisit the original review.",
  whenToUse: ["Before publishing", "For a second independent review"],
};
const oldDraft: Workflow = {
  id: "unfinished-review", title: "My unfinished work", description: "Preserve this draft",
  steps: [{ id: "old", promptId: review.id, note: "An authored note" }], whenToUse: [],
};
const confirm = vi.fn();

function entries(): SavedWorkflow[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => !!key?.startsWith(SAVED_WORKFLOW_PREFIX))
    .map((key) => JSON.parse(localStorage.getItem(key)!));
}
function definition(promptIds = [review.id, plan.id]) {
  return workflowFromSelection({ title: bundle.title, description: bundle.description, promptIds, promptsMap,
    guidance: bundle.workflow, whenToUse: bundle.whenToUse });
}
function catalog(selectedBundle = bundle) {
  return Response.json({
    schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
    prompts: [review, plan], bundles: [selectedBundle], workflows: [],
    meta: { promptCount: 2, bundleCount: 1, workflowCount: 0 },
  });
}

/** Keep the actual basket and registry mounted across simulated client navigation. */
function App({ initialPage = "basket", selectedBundle = bundle, locale = "en" }: {
  initialPage?: "basket" | "bundle" | "builder"; selectedBundle?: Bundle; locale?: string;
}) {
  const [page, setPage] = useState(initialPage);
  const [basketOpen, setBasketOpen] = useState(initialPage === "basket");
  useEffect(() => { push.mockImplementation(() => setPage("builder")); }, []);
  return (
    <RegistryProvider>
      <BasketProvider>
        <button onClick={() => setBasketOpen(true)}>Open basket</button>
        {page === "builder" ? <WorkflowsPage />
          : page === "bundle" ? <BundleDetails initialBundle={selectedBundle} locale={locale} />
            : <h1>Prompt catalog</h1>}
        <BasketSidebar isOpen={basketOpen} onClose={() => setBasketOpen(false)} />
      </BasketProvider>
    </RegistryProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  confirm.mockReturnValue(true);
  vi.stubGlobal("confirm", confirm);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(catalog()));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("selection to Workflow Builder", () => {
  it("opens the complete ordered basket as saved reusable steps without carrying prepared private inputs", async () => {
    localStorage.setItem("jfp-basket", JSON.stringify([plan.id, review.id]));
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Create workflow" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Prepare Prompts" }));
    fireEvent.change(await screen.findByLabelText("Step 1 Project"), { target: { value: "Private client project" } });
    fireEvent.change(screen.getByLabelText("Step 1 additional context"), { target: { value: "Private review notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to basket" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create workflow" }));

    await waitFor(() => expect(screen.getByLabelText("Workflow title")).toHaveValue("My prompt workflow"));
    expect(push).toHaveBeenCalledWith("/workflows");
    expect(screen.getByText("Steps (2)")).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual([plan.title, review.title]);
    expect(entries()).toHaveLength(1);
    expect(entries()[0].workflow.steps.map((step) => step.promptId)).toEqual([plan.id, review.id]);
    expect(JSON.stringify(entries())).not.toContain("Private");
    expect(localStorage.getItem("jfp-basket")).toBe(JSON.stringify([plan.id, review.id]));
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).toBeNull();
    fireEvent.click(screen.getAllByText("Inputs and preview")[0]);
    expect(screen.getByLabelText("Step 1 Project")).toHaveValue("");
    expect(screen.getByLabelText("Step 1 additional context")).toHaveValue("");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("customizes a bundle with repeated steps and exact guidance, then updates the same saved entry", async () => {
    render(<App initialPage="bundle" locale="es" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Customize as workflow" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Step 1 Project"), { target: { value: "Private bundle input" } });
    fireEvent.click(screen.getByRole("button", { name: "Customize as workflow" }));

    await waitFor(() => expect(screen.getByLabelText("Workflow title")).toHaveValue(bundle.title));
    expect(push).toHaveBeenCalledWith("/es/workflows");
    const saved = entries()[0];
    expect(saved.workflow).toEqual(definition(bundle.promptIds));
    expect(new Set(saved.workflow.steps.map((step) => step.id)).size).toBe(3);
    expect(screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual([review.title, plan.title, review.title]);
    expect(JSON.stringify(saved)).not.toContain("Private bundle input");
    fireEvent.click(screen.getAllByRole("button", { name: "Handoff note" })[0]);
    expect(screen.getByLabelText("Handoff note for step 1")).toHaveValue(bundle.workflow);
    fireEvent.change(screen.getByLabelText("Handoff note for step 1"), { target: { value: "My updated handoff\nKeep this line." } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(getSavedWorkflow(saved.id).workflow.steps[0].note).toBe("My updated handoff\nKeep this line."));
    expect(entries()).toHaveLength(1);
    expect(getSavedWorkflow(saved.id).workflow.whenToUse).toEqual(bundle.whenToUse);
    expect(getSavedWorkflow(saved.id).workflow.steps.slice(1)).toEqual(saved.workflow.steps.slice(1));
  });

  it("handles creation on the builder page once and keeps the current draft and private inputs when replacement is cancelled", async () => {
    localStorage.setItem("jfp-workflow-draft", JSON.stringify(oldDraft));
    localStorage.setItem("jfp-basket", JSON.stringify([plan.id]));
    render(<App initialPage="builder" />);
    await waitFor(() => expect(screen.getByRole("heading", { level: 4, name: review.title })).toBeInTheDocument());
    fireEvent.click(screen.getByText("Inputs and preview"));
    fireEvent.change(screen.getByLabelText("Step 1 Project"), { target: { value: "Unfinished private input" } });
    fireEvent.change(screen.getByLabelText("Step 1 additional context"), { target: { value: "Retain this context" } });
    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Open basket" }));
    fireEvent.click(screen.getByRole("button", { name: "Create workflow" }));
    await waitFor(() => expect(entries()).toHaveLength(1));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Workflow title")).toHaveValue(oldDraft.title);
    expect(screen.getByLabelText("Step 1 Project")).toHaveValue("Unfinished private input");
    expect(screen.getByLabelText("Step 1 additional context")).toHaveValue("Retain this context");
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).toBeNull();
    act(() => window.dispatchEvent(new Event(WORKFLOW_HANDOFF_EVENT)));
    expect(confirm).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "My workflows (1)" }));
    confirm.mockReturnValue(true);
    fireEvent.click(within(screen.getByRole("region", { name: "Saved workflows" })).getByRole("button", { name: "Open workflow" }));
    expect(screen.getByLabelText("Workflow title")).toHaveValue("My prompt workflow");
    expect(screen.getByRole("heading", { level: 4, name: plan.title })).toBeInTheDocument();
    expect(entries()).toHaveLength(1);
  });

  it("waits for hydration before asking to replace a persisted draft", async () => {
    localStorage.setItem("jfp-workflow-draft", JSON.stringify(oldDraft));
    await handoffWorkflow(definition(), () => {});
    confirm.mockReturnValue(false);
    const container = document.createElement("div");
    container.innerHTML = renderToString(<WorkflowsPage />);
    document.body.appendChild(container);
    render(<WorkflowsPage />, { container, hydrate: true });
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Workflow title")).toHaveValue(oldDraft.title);
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).toBeNull();
    expect(entries()).toHaveLength(1);
  });

  it("keeps the active editor and basket when saving fails or navigation throws, with a recoverable saved entry after navigation failure", async () => {
    localStorage.setItem("jfp-workflow-draft", JSON.stringify(oldDraft));
    localStorage.setItem("jfp-basket", JSON.stringify([plan.id]));
    render(<App initialPage="builder" />);
    await waitFor(() => expect(screen.getByRole("heading", { level: 4, name: review.title })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Open basket" }));
    const write = localStorage.setItem.bind(localStorage);
    const fail = vi.spyOn(window.localStorage, "setItem").mockImplementation((key, value) => {
      if (key.startsWith(SAVED_WORKFLOW_PREFIX)) throw new DOMException("Storage full", "QuotaExceededError");
      write(key, value);
    });
    fireEvent.click(screen.getByRole("button", { name: "Create workflow" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: expect.stringContaining("Could not save") })));
    expect(push).not.toHaveBeenCalled();
    expect(entries()).toEqual([]);
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).toBeNull();
    expect(screen.getByLabelText("Workflow title")).toHaveValue(oldDraft.title);

    fail.mockRestore();
    toast.mockClear();
    push.mockImplementationOnce(() => { throw new Error("Navigation failed"); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create workflow" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Create workflow" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: expect.stringContaining("saved in My workflows, but navigation failed") })));
    const request = readWorkflowHandoff()!;
    expect(getSavedWorkflow(request.savedWorkflowId).workflow.steps[0].promptId).toBe(plan.id);
    expect(screen.getByLabelText("Workflow title")).toHaveValue(oldDraft.title);
    expect(screen.getByRole("dialog", { name: "Shopping basket" })).toBeInTheDocument();
    expect(localStorage.getItem("jfp-basket")).toBe(JSON.stringify([plan.id]));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("blocks incomplete source selections instead of silently dropping unavailable members", async () => {
    const incomplete = { ...bundle, promptIds: [review.id, "withdrawn-member"] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(catalog(incomplete)));
    localStorage.setItem("jfp-basket", JSON.stringify(incomplete.promptIds));
    render(<App initialPage="bundle" selectedBundle={incomplete} />);
    await waitFor(() => expect(screen.getByLabelText("Step 1 Project")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Customize as workflow" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Open basket" }));
    expect(screen.getByRole("button", { name: "Create workflow" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove withdrawn-member from basket" })).toBeInTheDocument();
    expect(entries()).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it("keeps references and notes visible if prompts disappear after the selection was saved", async () => {
    await handoffWorkflow(definition([review.id, review.id]), () => {});
    render(<WorkflowsPage />);
    await waitFor(() => expect(screen.getByLabelText("Workflow title")).toHaveValue(bundle.title));
    expect(screen.getAllByRole("heading", { level: 4, name: review.id })).toHaveLength(2);
    expect(screen.getByText(/Some steps are unavailable in this catalog/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy as Markdown" })).toBeDisabled();
    fireEvent.click(screen.getAllByRole("button", { name: "Handoff note" })[0]);
    expect(screen.getByLabelText("Handoff note for step 1")).toHaveValue(bundle.workflow);
    expect(entries()[0].workflow.steps.map((step) => step.promptId)).toEqual([review.id, review.id]);
  });

  it("rejects invalid source definitions and private snapshots before staging or navigation", async () => {
    const select = (promptIds: string[]) => workflowFromSelection({ title: "Selection", description: "", promptIds, promptsMap });
    expect(() => select([])).toThrow("between 1 and 200");
    expect(() => select(Array.from({ length: 201 }, () => review.id))).toThrow("between 1 and 200");
    expect(() => select([review.id, embeddedPrompts[0].id])).toThrow("unavailable");
    expect(() => workflowFromSelection({ title: "Selection", description: "", promptIds: [review.id], promptsMap, guidance: "n".repeat(4001) })).toThrow("Cannot create");
    const navigate = vi.fn();
    await expect(handoffWorkflow({ ...definition(), inputs: { context: "Private snapshot" } } as Workflow, navigate)).rejects.toMatchObject({ code: "invalid" });
    expect(entries()).toEqual([]);
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("saves only opaque handoff IDs, retains newer requests, and reports unavailable session storage after a successful save", async () => {
    const navigate = vi.fn();
    await handoffWorkflow(definition(), navigate);
    const first = readWorkflowHandoff()!;
    expect(Object.keys(first).sort()).toEqual(["requestId", "savedWorkflowId", "version"]);
    expect(sessionStorage.getItem(WORKFLOW_HANDOFF_KEY)).not.toContain(review.content);
    await handoffWorkflow(definition([plan.id]), navigate);
    const second = readWorkflowHandoff()!;
    finishWorkflowHandoff(first.requestId);
    expect(readWorkflowHandoff()).toEqual(second);
    finishWorkflowHandoff(second.requestId);
    expect(readWorkflowHandoff()).toBeNull();

    const fail = vi.spyOn(window.sessionStorage, "setItem").mockImplementation(() => { throw new DOMException("Storage disabled", "SecurityError"); });
    await expect(handoffWorkflow(definition(), navigate)).rejects.toThrow("saved in My workflows");
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(entries()).toHaveLength(3);
    fail.mockRestore();
    sessionStorage.setItem(WORKFLOW_HANDOFF_KEY, JSON.stringify({ ...second, prompts: [{ content: "An unexpected private snapshot" }] }));
    expect(() => readWorkflowHandoff()).toThrow("could not be read");
  });
});

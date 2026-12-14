import JSZip from "jszip";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { prompts as embeddedPrompts } from "@jeffreysprompts/core/prompts/registry";
import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { PromptCollectionPreparation } from "./PromptCollectionPreparation";
import { BundleDetails } from "./BundleDetails";

const mockCopy = vi.fn().mockResolvedValue({ success: true });
const mockSuccess = vi.fn();
const mockError = vi.fn();
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: (...args: unknown[]) => mockCopy(...args) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: mockSuccess, error: mockError }) }));
vi.mock("@/components/history/HistoryTracker", () => ({ HistoryTracker: () => null }));
vi.mock("@/components/reporting/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/reviews", () => ({ ReviewList: () => null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const review: Prompt = {
  id: "collection-review", title: "Review", description: "Prepare a project review",
  category: "testing", tags: ["review"], author: "Test author", version: "2.0.0", created: "2026-01-01",
  content: "Review {{PROJECT}} in {{STYLE}} mode. Note: {{NOTE}}.",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
    { name: "NOTE", label: "Note", type: "multiline", default: "Original note" },
  ],
};
const plan: Prompt = { ...review, id: "collection-plan", title: "Plan", content: "Plan {{PROJECT}} carefully.", variables: [review.variables![0]] };
const promptMap = new Map([[review.id, review], [plan.id, plan]]);
const bundle: Bundle = {
  id: "prepared-release", title: "Release preparation", description: "Keep the full release guidance",
  version: "3.1.0", updatedAt: "2026-01-01", author: "Bundle author",
  promptIds: [review.id, plan.id], workflow: "Review first, then plan the release.",
  whenToUse: ["Before publishing a release"],
};
const downloads: Blob[] = [];
const filenames: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mockCopy.mockResolvedValue({ success: true });
  downloads.length = 0;
  filenames.length = 0;
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL(blob: Blob) { downloads.push(blob); return "blob:prepared-collection"; }
    static revokeObjectURL() {}
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    filenames.push(this.download);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fill(label: string, value: string) {
  fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
}

describe("PromptCollectionPreparation", () => {
  it("prepares an ordered collection with independent inputs, literal context and real Markdown/skill ZIP downloads offline", async () => {
    const network = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", network);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    render(<PromptCollectionPreparation title="A complete review" exportId="review-selection"
      promptIds={[review.id, plan.id]} promptsMap={promptMap} />);
    const copy = screen.getByRole("button", { name: "Copy prepared collection" });
    expect(copy).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download prepared Markdown" })).toBeDisabled();
    const literal = "Atlas $& ${raw} `code`";
    fill("Step 1 Project", literal);
    fireEvent.change(screen.getByRole("combobox", { name: "Step 1 Style" }), { target: { value: "full" } });
    fill("Step 1 Note", "");
    fill("Step 1 additional context", "Private context {{KEEP_LITERAL}}.");
    fill("Step 2 Project", "Another project");
    expect(copy).toBeEnabled();
    fireEvent.click(copy);
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const copied = mockCopy.mock.calls[0][0] as string;
    expect(copied).toContain(`# A complete review`);
    expect(copied).toContain(`Review ${literal} in full mode. Note: .`);
    expect(copied).toContain("**Context:**\nPrivate context {{KEEP_LITERAL}}.");
    expect(copied).toContain("Plan Another project carefully.");
    expect(copied.indexOf(`Review ${literal}`)).toBeLessThan(copied.indexOf("Plan Another project carefully."));

    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared Markdown" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(await downloads[0].text()).toBe(copied);
    expect(filenames[0]).toBe("review-selection-prepared.md");
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared skills ZIP" }));
    await waitFor(() => expect(downloads).toHaveLength(2));
    const skills = await JSZip.loadAsync(await downloads[1].arrayBuffer());
    const firstSkill = await skills.file("1-collection-review/SKILL.md")!.async("string");
    const secondSkill = await skills.file("2-collection-plan/SKILL.md")!.async("string");
    expect(firstSkill).toContain(`Review ${literal} in full mode. Note: .`);
    expect(firstSkill).toContain("Private context {{KEEP_LITERAL}}.");
    expect(firstSkill).toContain("version: 2.0.0");
    expect(secondSkill).toContain("Plan Another project carefully.");
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared Markdown files" }));
    await waitFor(() => expect(downloads).toHaveLength(3));
    const markdownFiles = await JSZip.loadAsync(await downloads[2].arrayBuffer());
    expect(await markdownFiles.file("1-collection-review.md")!.async("string")).toContain(`Review ${literal}`);
    expect(await markdownFiles.file("2-collection-plan.md")!.async("string")).toContain("Plan Another project carefully.");
    expect(network).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(review.content).toContain("{{PROJECT}}");
  });

  it("keeps bundle guidance, provenance and separately prepared repeated members in complete Markdown and SKILL", async () => {
    const repeated = { ...bundle, promptIds: [plan.id, plan.id] };
    render(<PromptCollectionPreparation title={repeated.title} bundle={repeated}
      promptIds={repeated.promptIds} promptsMap={promptMap} />);
    fill("Step 1 Project", "First release");
    fill("Step 2 Project", "Second release");
    const copy = screen.getByRole("button", { name: "Copy prepared bundle" });
    fireEvent.click(copy);
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const copied = mockCopy.mock.calls[0][0] as string;
    expect(copied).toContain(repeated.workflow);
    expect(copied).toContain(repeated.whenToUse![0]);
    expect(copied).toContain("**Version:** 3.1.0");
    expect(copied.indexOf("Plan First release carefully.")).toBeLessThan(copied.indexOf("Plan Second release carefully."));
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared SKILL.md" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    const skill = await downloads[0].text();
    expect(skill).toContain("version: 3.1.0");
    expect(skill).toContain("author: Bundle author");
    expect(skill).toContain("source: https://jeffreysprompts.com/bundles/prepared-release");
    expect(skill).toContain(repeated.workflow);
    expect(skill).toContain(repeated.whenToUse![0]);
    expect(skill.indexOf("Plan First release carefully.")).toBeLessThan(skill.indexOf("Plan Second release carefully."));
    expect(skill).not.toContain("{{PROJECT}}");
    expect(repeated.promptIds).toEqual([plan.id, plan.id]);
  });

  it("copies a single prepared body and exports its own metadata without synthetic bundle provenance", async () => {
    render(<PromptCollectionPreparation title={plan.title} promptIds={[plan.id]} promptsMap={promptMap} />);
    fill("Step 1 Project", "An exact target");
    fill("Step 1 additional context", "Context stays literal.");
    const copy = screen.getByRole("button", { name: "Copy prepared prompt" });
    fireEvent.click(copy);
    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith("Plan An exact target carefully.\n\n---\n\n**Context:**\nContext stays literal."));
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared Markdown" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    const markdown = await downloads[0].text();
    expect(markdown).toContain("**Author:** Test author");
    expect(markdown).toContain("Plan An exact target carefully.");
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared SKILL.md" }));
    await waitFor(() => expect(downloads).toHaveLength(2));
    const skill = await downloads[1].text();
    expect(skill).toContain("name: collection-plan");
    expect(skill).toContain("source: https://jeffreysprompts.com/prompts/collection-plan");
    expect(skill).not.toContain("type: bundle");
  });

  it("uses only the authorized prompt map and never exports an incomplete selection", () => {
    const missingId = embeddedPrompts[0].id;
    render(<PromptCollectionPreparation title="Incomplete" promptIds={[plan.id, missingId]}
      promptsMap={new Map([[plan.id, plan]])} />);
    fill("Step 1 Project", "Prepared but incomplete");
    expect(screen.getByText(new RegExp("Unavailable: " + missingId))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy prepared collection" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download prepared skills ZIP" })).toBeDisabled();
    expect(mockCopy).not.toHaveBeenCalled();
    expect(downloads).toHaveLength(0);
  });

  it("blocks file reads and oversized inputs, cancels stale reads on selection changes, and resets session values", async () => {
    const source: Prompt = {
      ...plan, id: "source-review", content: "Inspect {{PATH}}:\n{{SOURCE}}",
      variables: [
        { name: "PATH", label: "Path", type: "path", required: true, default: "src/main.ts" },
        { name: "SOURCE", label: "Source", type: "file", required: true },
      ],
    };
    const snapshot = new Map([[source.id, source], [plan.id, plan]]);
    const view = render(<PromptCollectionPreparation title="Source" promptIds={[source.id]} promptsMap={snapshot} />);
    fill("Step 1 Source", "Current source");
    const copy = screen.getByRole("button", { name: "Copy prepared prompt" });
    expect(copy).toBeEnabled();
    let resolveRead!: (buffer: ArrayBuffer) => void;
    const file = new File(["next source"], "next.ts", { type: "text/plain" });
    vi.spyOn(file, "arrayBuffer").mockImplementation(() => new Promise((resolve) => { resolveRead = resolve; }));
    const textarea = screen.getByRole("textbox", { name: "Step 1 Source" });
    fireEvent.change(document.getElementById(textarea.id + "-file")!, { target: { files: [file] } });
    expect(copy).toBeDisabled();
    await act(async () => resolveRead(new TextEncoder().encode("Loaded source ✓").buffer));
    await waitFor(() => expect(textarea).toHaveValue("Loaded source ✓"));
    expect(screen.getByLabelText("Prepared prompt for step 1")).toHaveTextContent("Inspect src/main.ts: Loaded source ✓");
    fill("Step 1 additional context", "a".repeat(160_000));
    fill("Step 1 Source", "b".repeat(160_000));
    expect(copy).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/256/);
    fireEvent.click(screen.getByRole("button", { name: "Reset filled values" }));
    expect(screen.getByRole("textbox", { name: "Step 1 Source" })).toHaveValue("");
    expect(screen.getByRole("textbox", { name: "Step 1 additional context" })).toHaveValue("");
    expect(screen.getByRole("textbox", { name: "Step 1 Path" })).toHaveValue("src/main.ts");
    const currentTextarea = screen.getByRole("textbox", { name: "Step 1 Source" });
    fireEvent.change(document.getElementById(currentTextarea.id + "-file")!, { target: { files: [file] } });
    view.rerender(<PromptCollectionPreparation title="Different selection" promptIds={[plan.id]} promptsMap={snapshot} />);
    await act(async () => resolveRead(new TextEncoder().encode("Old file must not leak").buffer));
    expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toHaveValue("");
    expect(screen.queryByText(/Old file must not leak/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy prepared prompt" })).toBeDisabled();
  });

  it("retains distinct files for repeated collection members", async () => {
    render(<PromptCollectionPreparation title="Two passes" promptIds={[plan.id, plan.id]} promptsMap={promptMap} />);
    fill("Step 1 Project", "First pass");
    fill("Step 2 Project", "Second pass");
    fireEvent.click(screen.getByRole("button", { name: "Download prepared skills ZIP" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    const zip = await JSZip.loadAsync(await downloads[0].arrayBuffer());
    expect(await zip.file("1-collection-plan/SKILL.md")!.async("string")).toContain("Plan First pass carefully.");
    expect(await zip.file("2-collection-plan/SKILL.md")!.async("string")).toContain("Plan Second pass carefully.");
  });

  it("surfaces copy failures without losing completed inputs", async () => {
    mockCopy.mockResolvedValue({ success: false });
    render(<PromptCollectionPreparation title="Retry copy" promptIds={[plan.id]} promptsMap={promptMap} />);
    fill("Step 1 Project", "Preserved input");
    fireEvent.click(screen.getByRole("button", { name: "Copy prepared prompt" }));
    await waitFor(() => expect(mockError).toHaveBeenCalledWith("Copy failed", "Please try again."));
    expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toHaveValue("Preserved input");
    expect(screen.getByRole("button", { name: "Copy prepared prompt" })).toBeEnabled();
  });

  it("keeps reusable bundle templates separate from prepared browser values", async () => {
    const { RegistryProvider } = await import("@/contexts/registry-context");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      schemaVersion: 1, version: "1.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [review, plan], bundles: [bundle], workflows: [],
      meta: { promptCount: 2, bundleCount: 1, workflowCount: 0 },
    })));
    render(<RegistryProvider><BundleDetails initialBundle={bundle} locale="en" /></RegistryProvider>);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toBeInTheDocument());
    const section = within(screen.getByRole("region", { name: "Prepare this bundle" }));
    expect(section.getByRole("button", { name: "Copy prepared bundle" })).toBeDisabled();
    const original = screen.getByRole("link", { name: "Download original SKILL.md" });
    const originalBody = decodeURIComponent(original.getAttribute("href")!.split(",").slice(1).join(","));
    fill("Step 1 Project", "Session-only review");
    fill("Step 2 Project", "Session-only plan");
    expect(section.getByRole("button", { name: "Copy prepared bundle" })).toBeEnabled();
    expect(originalBody).toContain("{{PROJECT}}");
    expect(originalBody).not.toContain("Session-only review");
    expect(decodeURIComponent(original.getAttribute("href")!.split(",").slice(1).join(","))).toBe(originalBody);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getPrompt, prompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { PromptContent } from "./PromptContent";
import PromptPage, { generateMetadata } from "./page";

let catalog: {
  source: "embedded" | "api" | "offline";
  initialized: boolean;
  promptsMap: Map<string, Prompt>;
};
vi.mock("@/contexts/registry-context", () => ({ useRegistry: () => catalog }));

const copy = vi.fn().mockResolvedValue({ success: true });
const showError = vi.fn();
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => copy(...args),
  copyTextPromiseToClipboard: async (text: Promise<string>) => copy(await text),
}));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: vi.fn(), error: (...args: unknown[]) => showError(...args) }),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));
vi.mock("@/components/RelatedPrompts", () => ({ RelatedPrompts: () => null }));
vi.mock("@/components/ChangelogAccordion", () => ({ ChangelogAccordion: () => null }));
vi.mock("@/components/reviews", () => ({ ReviewList: () => null }));
vi.mock("@/components/reporting/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/sharing/ShareDialog", () => ({ ShareDialog: () => null }));

describe("PromptContent compiled exports", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    catalog = { source: "embedded", initialized: true, promptsMap: new Map(prompts.map((prompt) => [prompt.id, prompt])) };
    // Export the real registry through the shared compiler with no network.
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network unavailable"));
  });

  afterEach(() => vi.restoreAllMocks());

  it("downloads the preview's context and installs the same compiled content", async () => {
    const prompt = getPrompt("idea-wizard")!;
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:prompt");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PromptContent prompt={prompt} />);
    const context = "Review project café. Keep $(printf literal) as text.";
    fireEvent.change(screen.getByPlaceholderText(/Paste code, documentation/), { target: { value: context } });

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    const compiled = copy.mock.calls[0][0] as string;
    expect(compiled).toBe(`${prompt.content}\n\n---\n\n**Context:**\n${context}`);

    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(1));
    const skill = await (createUrl.mock.calls[0][0] as Blob).text();
    expect(skill).toContain(compiled);
    expect(skill).toContain("name: idea-wizard");

    await waitFor(() => expect(screen.getByRole("button", { name: "Install" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(2));
    expect(copy.mock.calls[1][0]).toContain(skill);
    expect(copy.mock.calls[1][0]).toContain("<< 'JFP_SKILL'");
    expect(showError).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalledWith("/api/export", expect.anything());
  });

  it("displays authored defaults and rejects missing required variables", () => {
    const prompt = {
      ...getPrompt("idea-wizard")!,
      content: "Review {{PROJECT}} for {{ENV}}",
      variables: [
        { name: "PROJECT", label: "Project", type: "text" as const, required: true },
        { name: "ENV", label: "Environment", type: "select" as const, default: "staging", options: ["staging", "production"] },
      ],
    };
    render(<PromptContent prompt={prompt} />);
    expect(screen.getByRole("combobox", { name: "Environment" })).toHaveTextContent("staging");
    expect(screen.getByText("Review {{PROJECT}} for staging")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(copy).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledTimes(3);
    expect(showError).toHaveBeenCalledWith("Complete the prompt", "Required: Project.");
  });

  it("downloads and installs a newly published prompt using the displayed variables", async () => {
    const prompt = {
      ...getPrompt("idea-wizard")!,
      id: "new-live-review",
      title: "Live review",
      content: "Review {{PROJECT}} using the latest published guidance.",
      variables: [{ name: "PROJECT", label: "Project", type: "text" as const, required: true }],
    };
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:live-prompt");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    catalog = { source: "embedded", initialized: false, promptsMap: new Map() };
    const params = Promise.resolve({ id: prompt.id });
    const { rerender } = render(await PromptPage({ params }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading prompt");
    expect(screen.queryByRole("button", { name: "Download" })).not.toBeInTheDocument();

    catalog = { source: "api", initialized: true, promptsMap: new Map([[prompt.id, prompt]]) };
    rerender(await PromptPage({ params }));
    fireEvent.change(screen.getByLabelText(/Project/), { target: { value: "My app" } });
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledOnce());
    const skill = await (createUrl.mock.calls[0][0] as Blob).text();
    expect(skill).toContain("Review My app using the latest published guidance.");

    await waitFor(() => expect(screen.getByRole("button", { name: "Install" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(copy).toHaveBeenCalledOnce());
    expect(copy.mock.calls[0][0]).toContain(skill);
    expect(showError).not.toHaveBeenCalled();
  });

  it("keeps edits while updating the published body and removes actions for withdrawn prompts", async () => {
    const initial = {
      ...getPrompt("idea-wizard")!,
      content: "Original instructions for {{PROJECT}}.",
      variables: [{ name: "PROJECT", label: "Project", type: "text" as const, required: true }],
    };
    const current = { ...initial, title: "Current review", content: "Updated instructions for {{PROJECT}}." };
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:current-prompt");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const { rerender } = render(<PromptContent prompt={initial} />);
    fireEvent.change(screen.getByLabelText(/Project/), { target: { value: "My project" } });

    catalog = { source: "api", initialized: true, promptsMap: new Map([[current.id, current]]) };
    rerender(<PromptContent prompt={initial} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Current review");
    expect(screen.getByLabelText(/Project/)).toHaveValue("My project");
    expect(screen.queryByText(/Original instructions/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith("Updated instructions for My project."));
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledOnce());
    expect(await (createUrl.mock.calls[0][0] as Blob).text()).toContain("Updated instructions for My project.");

    catalog = { source: "api", initialized: true, promptsMap: new Map() };
    rerender(<PromptContent prompt={initial} />);
    expect(screen.getByRole("status")).toHaveTextContent("unavailable in the current catalog");
    for (const name of ["Copy", "Download", "Install"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    expect(screen.queryByText(/Updated instructions/)).not.toBeInTheDocument();

    catalog = { source: "offline", initialized: true, promptsMap: new Map([[current.id, current]]) };
    rerender(<PromptContent prompt={initial} />);
    expect(screen.getByLabelText(/Project/)).toHaveValue("My project");
    expect(screen.getByText("Updated instructions for My project.")).toBeInTheDocument();
  });

  it("reports an unknown prompt only after catalog initialization and preserves embedded metadata", async () => {
    const id = "not-in-any-catalog";
    catalog = { source: "embedded", initialized: false, promptsMap: new Map() };
    const { rerender } = render(await PromptPage({ params: Promise.resolve({ id }) }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading prompt");
    catalog = { source: "api", initialized: true, promptsMap: new Map() };
    rerender(await PromptPage({ params: Promise.resolve({ id }) }));
    expect(screen.getByRole("status")).toHaveTextContent("unavailable");
    expect(screen.getByRole("link", { name: "Browse prompts" })).toHaveAttribute("href", "/");

    expect(await generateMetadata({ params: Promise.resolve({ id }) })).toMatchObject({
      robots: { index: false, follow: true },
    });
    const prompt = getPrompt("idea-wizard")!;
    expect(await generateMetadata({ params: Promise.resolve({ id: prompt.id }) })).toMatchObject({
      title: `${prompt.title} | JeffreysPrompts`,
      description: prompt.description.slice(0, 160),
      openGraph: { title: prompt.title, url: `https://jeffreysprompts.com/prompts/${prompt.id}` },
    });
  });

  it("waits for imported files and preserves their content in copy, download and install", async () => {
    const prompt = {
      ...getPrompt("idea-wizard")!,
      content: "Review {{SOURCE}}",
      variables: [{ name: "SOURCE", label: "Source code", type: "file" as const, required: true }],
    };
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:file-prompt");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PromptContent prompt={prompt} />);
    const source = "const café = '🚀';\n";
    const file = new File(["Project notes"], "README.md");
    const bytes = await file.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(document.getElementById("SOURCE-file")!, { target: { files: [new File([source], "main.ts")] } });
    fireEvent.change(document.getElementById("context-file")!, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Source code" })).toHaveValue(source));
    for (const name of ["Copy", "Download", "Install"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(copy).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
    await act(async () => finish(bytes));
    expect(screen.getByRole("textbox", { name: "Additional Context" })).toHaveValue("Project notes");
    const expected = `Review ${source}\n\n---\n\n**Context:**\nProject notes`;
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith(expected));
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledOnce());
    expect(await (createUrl.mock.calls[0][0] as Blob).text()).toContain(expected);
    await waitFor(() => expect(screen.getByRole("button", { name: "Install" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(2));
    expect(copy.mock.calls[1][0]).toContain(expected);
    expect(globalThis.fetch).not.toHaveBeenCalledWith("/api/export", expect.anything());
  });

  it("preserves oversized pasted context and prevents truncated copies or exports", () => {
    render(<PromptContent prompt={getPrompt("idea-wizard")!} />);
    const pasted = "é".repeat(102401);
    const field = screen.getByRole("textbox", { name: "Additional Context" });
    fireEvent.change(field, { target: { value: pasted } });
    for (const name of ["Copy", "Download", "Install"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    expect(copy).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledTimes(3);
    expect(showError).toHaveBeenCalledWith("Prompt is too large", "Additional context must be 200 KB or smaller.");
    expect(field).toHaveValue(pasted);
  });

  it("keeps context and pending file reads scoped to their prompt", async () => {
    const { rerender } = render(<PromptContent prompt={getPrompt("idea-wizard")!} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Additional Context" }), { target: { value: "First prompt only" } });
    const file = new File(["Private old prompt context"], "slow.txt");
    const bytes = await file.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(document.getElementById("context-file")!, { target: { files: [file] } });
    expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
    rerender(<PromptContent prompt={getPrompt("readme-reviser")!} />);
    await act(async () => finish(bytes));
    expect(screen.getByRole("textbox", { name: "Additional Context" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
    expect(screen.queryByText(/First prompt only|Private old prompt context/)).not.toBeInTheDocument();
  });
  it("edits inferred prototype names as literal values without inherited defaults", async () => {
    const prompt = {
      ...getPrompt("idea-wizard")!,
      content: "Review {{constructor}} with {{toString}} and {{__proto__}}.",
      variables: [],
    };
    render(<PromptContent prompt={prompt} />);
    for (const [name, value] of [["constructor", "literal constructor"], ["toString", "literal string"], ["__proto__", "literal prototype"]]) {
      const field = document.getElementById("" + name)!;
      expect(field).toHaveValue("");
      fireEvent.change(field, { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith("Review literal constructor with literal string and literal prototype."));
  });

});

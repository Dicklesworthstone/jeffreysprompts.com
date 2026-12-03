/**
 * Tests for PromptDetailModal component.
 *
 * Verifies rendering, copy, download, close behavior, variable extraction,
 * and context appending.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PromptDetailModal } from "./PromptDetailModal";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { promptsById } from "@jeffreysprompts/core/prompts/registry";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("framer-motion", () => ({
  motion: {
    div: ({ children, ...props }: Record<string, unknown>) => {
      const { initial, animate, transition, whileHover, whileTap, style, ...rest } = props;
      return <div {...rest}>{children as React.ReactNode}</div>;
    },
    span: ({ children, ...props }: Record<string, unknown>) => {
      const { initial, animate, exit, ...rest } = props;
      return <span {...rest}>{children as React.ReactNode}</span>;
    },
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => false,
}));

vi.mock("@/hooks/useIsMobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/history/client", () => ({
  trackHistoryView: vi.fn(),
}));

const mockCopyToClipboard = vi.fn().mockResolvedValue({ success: true });
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => mockCopyToClipboard(...args),
  copyTextPromiseToClipboard: async (text: Promise<string>) => mockCopyToClipboard(await text),
}));

vi.mock("@/components/ratings", () => ({
  RatingButton: () => <div data-testid="rating-button">Rate</div>,
  RatingDisplay: () => <div data-testid="rating-display">Rating</div>,
}));

vi.mock("@/components/reviews", () => ({
  ReviewList: () => <div data-testid="review-list">Reviews</div>,
}));

vi.mock("@/components/CostBadge", () => ({
  CostBadge: ({ tokens }: { tokens: number }) => <span data-testid="cost-badge">{tokens} tokens cost</span>,
}));

const mockError = vi.fn();
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({
    success: vi.fn(),
    error: (...args: unknown[]) => mockError(...args),
  }),
}));

vi.mock("@/components/ui/bottom-sheet", () => ({
  BottomSheet: ({ children, open, title }: { children: React.ReactNode; open: boolean; title: string }) =>
    open ? <div data-testid="bottom-sheet" aria-label={title}>{children}</div> : null,
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const basePrompt: Prompt = {
  id: "test-prompt",
  title: "Test Prompt",
  description: "A test prompt for unit testing",
  category: "testing",
  tags: ["test", "unit", "vitest"],
  author: "Test Author",
  version: "1.0.0",
  content: "Run all tests in {{PROJECT_NAME}} with coverage enabled.",
  featured: true,
  difficulty: "intermediate",
  estimatedTokens: 200,
  created: "2026-01-01",
};

const promptWithVars: Prompt = {
  ...basePrompt,
  id: "var-prompt",
  title: "Variable Prompt",
  content: "Deploy {{APP_NAME}} to {{ENVIRONMENT}} using {{TOOL}}.",
  variables: [
    { name: "APP_NAME", label: "Application Name", type: "text", required: true },
    { name: "ENVIRONMENT", label: "Environment", type: "select", options: ["staging", "production"] },
  ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const previousRegistryEntries = [basePrompt, promptWithVars].map((prompt) => ({
  id: prompt.id,
  value: promptsById.get(prompt.id),
}));

describe("PromptDetailModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    promptsById.set(basePrompt.id, basePrompt);
    promptsById.set(promptWithVars.id, promptWithVars);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const { id, value } of previousRegistryEntries) {
      if (value) promptsById.set(id, value);
      else promptsById.delete(id);
    }
  });

  it("returns null when prompt is null", () => {
    const { container } = render(
      <PromptDetailModal prompt={null} open={true} onClose={vi.fn()} />
    );
    expect(container.innerHTML).toBe("");
  });

  it.each([null, [], "invalid shape", { APP_NAME: 42, ENVIRONMENT: {}, TOOL: null }])(
    "repairs malformed stored variables through the editor: %j", async (stored) => {
      localStorage.setItem(`jfp-vars-${promptWithVars.id}`, JSON.stringify(stored));
      render(<PromptDetailModal prompt={promptWithVars} open onClose={vi.fn()} />);
      const app = screen.getByLabelText(/Application Name/);
      expect(app).toHaveValue("");
      fireEvent.change(app, { target: { value: "Recovered project" } });
      fireEvent.change(document.getElementById("var-TOOL")!, { target: { value: "Bun" } });
      fireEvent.click(screen.getByRole("button", { name: "Copy Final Prompt" }));
      await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledWith(
        "Deploy Recovered project to {{ENVIRONMENT}} using Bun."
      ));
    }
  );

  it("renders prompt title in dialog", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("Test Prompt")).toBeInTheDocument();
  });

  it("shows category badge", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("testing")).toBeInTheDocument();
  });

  it("shows tags", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("test")).toBeInTheDocument();
    expect(screen.getByText("unit")).toBeInTheDocument();
    expect(screen.getByText("vitest")).toBeInTheDocument();
  });

  it("shows description", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("A test prompt for unit testing")).toBeInTheDocument();
  });

  it("shows featured badge when prompt is featured", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("Featured")).toBeInTheDocument();
  });

  it("shows cost badge when estimatedTokens is set", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByTestId("cost-badge")).toBeInTheDocument();
  });

  it("renders rating display and button", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByTestId("rating-display")).toBeInTheDocument();
    expect(screen.getByTestId("rating-button")).toBeInTheDocument();
  });

  it("renders review list", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByTestId("review-list")).toBeInTheDocument();
  });

  it("shows variable inputs for prompts with variables", () => {
    render(
      <PromptDetailModal prompt={promptWithVars} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("Customize Variables")).toBeInTheDocument();
    expect(screen.getByText("Application Name")).toBeInTheDocument();
    expect(screen.getByText("Environment")).toBeInTheDocument();
  });

  it("shows additional context textarea", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("Additional Context")).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Paste code, file contents/)).toBeInTheDocument();
  });

  it("shows action buttons (copy, install, download)", () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("Copy Final Prompt")).toBeInTheDocument();
    expect(screen.getByText("Terminal Install")).toBeInTheDocument();
    expect(screen.getByText("Save .md File")).toBeInTheDocument();
  });

  it("copies rendered content when copy button clicked", async () => {
    render(
      <PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />
    );

    const copyButton = screen.getByText("Copy Final Prompt").closest("button")!;
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(mockCopyToClipboard).toHaveBeenCalledTimes(1);
    });

    // Optional unfilled variables remain visible instead of invented values.
    const copiedText = mockCopyToClipboard.mock.calls[0][0] as string;
    expect(copiedText).toBe(basePrompt.content);
  });

  it("copies a complete install command while offline", async () => {
    const offlineFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network unavailable"));
    render(<PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Terminal Install" }));

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledTimes(1));
    const copiedText = mockCopyToClipboard.mock.calls[0][0] as string;
    expect(copiedText).toContain('dir="$HOME/.config/claude/skills/test-prompt"');
    expect(copiedText).toContain('target="SKILL.md"');
    expect(copiedText).toContain(basePrompt.content);
    expect(copiedText).toContain("x_jfp_generated: true");
    expect(offlineFetch).not.toHaveBeenCalled();
  });

  it("uses authored defaults in both inputs and preview", () => {
    const prompt = {
      ...basePrompt,
      variables: [{ name: "PROJECT_NAME", label: "Project", type: "text" as const, default: "Authored default" }],
    };
    render(<PromptDetailModal prompt={prompt} open={true} onClose={vi.fn()} />);
    expect(screen.getByLabelText("Project")).toHaveValue("Authored default");
    expect(screen.getByText("Run all tests in Authored default with coverage enabled.")).toBeInTheDocument();
  });

  it("validates required fields before copy, install or download", () => {
    render(<PromptDetailModal prompt={promptWithVars} open={true} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy Final Prompt" }));
    fireEvent.click(screen.getByRole("button", { name: "Terminal Install" }));
    fireEvent.click(screen.getByRole("button", { name: "Save .md File" }));
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(mockError).toHaveBeenCalledTimes(3);
    expect(mockError).toHaveBeenCalledWith("Complete the prompt", expect.stringContaining("Application Name"));
  });

  it("keeps filled variables and context in copy, download and install", async () => {
    const user = userEvent.setup();
    const offlineFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network unavailable"));
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:prompt");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PromptDetailModal prompt={promptWithVars} open={true} onClose={vi.fn()} />);
    await user.type(screen.getByLabelText(/Application Name/), "Demo");
    await user.type(screen.getByLabelText(/Additional Context/), "Private project context");

    fireEvent.click(screen.getByRole("button", { name: "Copy Final Prompt" }));
    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalled());
    const preview = mockCopyToClipboard.mock.calls[0][0] as string;
    expect(preview).toContain("Deploy Demo");
    expect(preview).toContain("**Context:**\nPrivate project context");

    fireEvent.click(screen.getByRole("button", { name: "Save .md File" }));
    const download = createUrl.mock.calls[0][0] as Blob;
    expect(await download.text()).toBe(preview);

    fireEvent.click(screen.getByRole("button", { name: "Terminal Install" }));
    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledTimes(2));
    const installed = mockCopyToClipboard.mock.calls[1][0] as string;
    expect(installed).toContain(preview);
    expect(installed).toContain("x_jfp_generated: true");
    expect(offlineFetch).not.toHaveBeenCalled();
  });

  it("installs a newly published prompt that is absent from the embedded registry", async () => {
    const prompt = { ...basePrompt, id: "new-live-prompt", content: "New catalog content {{PROJECT_NAME}}" };
    render(<PromptDetailModal prompt={prompt} open={true} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Project Name"), { target: { value: "Demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Terminal Install" }));
    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledTimes(1));
    expect(mockCopyToClipboard.mock.calls[0][0]).toContain("New catalog content Demo");
    expect(mockError).not.toHaveBeenCalled();
  });

  it("waits for imported source and context files before every offline output", async () => {
    const prompt: Prompt = {
      ...basePrompt,
      content: "Review this source:\n{{SOURCE}}",
      variables: [{ name: "SOURCE", label: "Source code", type: "file", required: true }],
    };
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Network unavailable"));
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:files");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PromptDetailModal prompt={prompt} open={true} onClose={vi.fn()} />);
    const source = "const café = `Keep ${HOME} literal`;\n";
    const file = new File([source], "main.ts");
    const bytes = await file.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(document.getElementById("var-SOURCE-file")!, { target: { files: [file] } });
    fireEvent.drop(screen.getByRole("textbox", { name: "Additional Context" }), {
      dataTransfer: { files: [new File(["Private project notes"], "notes.md")], types: ["Files"] },
    });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Additional Context" })).toHaveValue("Private project notes"));
    // Finishing one field must not enable outputs while another is still loading.
    for (const name of ["Copy Final Prompt", "Save .md File", "Terminal Install"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
    await act(async () => finish(bytes));
    expect(screen.getByRole("textbox", { name: "Source code" })).toHaveValue(source);

    fireEvent.click(screen.getByRole("button", { name: "Copy Final Prompt" }));
    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledOnce());
    const expected = `Review this source:\n${source}\n\n---\n\n**Context:**\nPrivate project notes`;
    expect(mockCopyToClipboard.mock.calls[0][0]).toBe(expected);
    fireEvent.click(screen.getByRole("button", { name: "Save .md File" }));
    expect(await (createUrl.mock.calls[0][0] as Blob).text()).toBe(expected);
    fireEvent.click(screen.getByRole("button", { name: "Terminal Install" }));
    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledTimes(2));
    expect(mockCopyToClipboard.mock.calls[1][0]).toContain(expected);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves oversized pasted context and blocks every output until it is shortened", () => {
    render(<PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />);
    const pasted = "é".repeat(102401);
    const field = screen.getByRole("textbox", { name: "Additional Context" });
    fireEvent.change(field, { target: { value: pasted } });
    for (const name of ["Copy Final Prompt", "Save .md File", "Terminal Install"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(mockError).toHaveBeenCalledTimes(3);
    expect(mockError).toHaveBeenCalledWith("Prompt is too large", "Additional context must be 200 KB or smaller.");
    expect(field).toHaveValue(pasted);
  });

  it("discards old context and pending files when switching prompts", async () => {
    const { rerender } = render(<PromptDetailModal prompt={basePrompt} open={true} onClose={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Additional Context" }), { target: { value: "First prompt only" } });
    const file = new File(["Private old prompt context"], "slow.txt");
    const bytes = await file.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(document.getElementById("context-file")!, { target: { files: [file] } });
    expect(screen.getByRole("button", { name: "Copy Final Prompt" })).toBeDisabled();
    rerender(<PromptDetailModal prompt={promptWithVars} open={true} onClose={vi.fn()} />);
    await act(async () => finish(bytes));
    expect(screen.getByRole("textbox", { name: "Additional Context" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Copy Final Prompt" })).toBeEnabled();
    expect(screen.queryByText(/First prompt only|Private old prompt context/)).not.toBeInTheDocument();
  });

  it("when to use and tips sections render when present", () => {
    const promptWithTips: Prompt = {
      ...basePrompt,
      whenToUse: ["Starting a project", "Code review"],
      tips: ["Use with ultrathink"],
    };
    render(
      <PromptDetailModal prompt={promptWithTips} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("When to Use")).toBeInTheDocument();
    expect(screen.getByText("Starting a project")).toBeInTheDocument();
    expect(screen.getByText("Expert Tips")).toBeInTheDocument();
    expect(screen.getByText("Use with ultrathink")).toBeInTheDocument();
  });

  it("extracts undeclared variables from content", () => {
    const promptWithUndeclaredVars: Prompt = {
      ...basePrompt,
      content: "Test {{UNDECLARED_VAR}} in {{ANOTHER_VAR}}",
      variables: [],
    };
    render(
      <PromptDetailModal prompt={promptWithUndeclaredVars} open={true} onClose={vi.fn()} />
    );
    expect(screen.getByText("Customize Variables")).toBeInTheDocument();
  });
  it("edits inferred prototype names as literal values without inherited defaults", async () => {
    const prompt = {
      ...basePrompt,
      content: "Review {{constructor}} with {{toString}} and {{__proto__}}.",
      variables: [],
    };
    render(<PromptDetailModal prompt={prompt} open onClose={vi.fn()} />);
    for (const [name, value] of [["constructor", "literal constructor"], ["toString", "literal string"], ["__proto__", "literal prototype"]]) {
      const field = document.getElementById("var-" + name)!;
      expect(field).toHaveValue("");
      fireEvent.change(field, { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Copy Final Prompt" }));
    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledWith("Review literal constructor with literal string and literal prototype."));
  });

});

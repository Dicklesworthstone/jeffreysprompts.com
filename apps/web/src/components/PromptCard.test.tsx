/**
 * Unit tests for PromptCard component
 *
 * Tests rendering, interactions (copy, basket, click), and accessibility.
 * Philosophy: NO mocks except clipboard API - test real component behavior.
 *
 * @see @/components/PromptCard.tsx
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BasketProvider } from "@/contexts/basket-context";
import { PromptCard } from "./PromptCard";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";

// Mock prompt data
const mockPrompt: Prompt = {
  id: "test-prompt",
  title: "Test Prompt Title",
  description: "This is a test prompt description for testing purposes.",
  category: "ideation",
  tags: ["test", "mock", "example", "vitest", "extra-tag"],
  author: "Test Author",
  twitter: "@testauthor",
  version: "1.0.0",
  featured: false,
  difficulty: "intermediate",
  estimatedTokens: 250,
  created: "2024-01-01",
  content: "This is the prompt content. It can be quite long and detailed. ".repeat(10),
};

const featuredPrompt: Prompt = {
  ...mockPrompt,
  id: "featured-prompt",
  title: "Featured Prompt",
  featured: true,
};

const beginnerPrompt: Prompt = {
  ...mockPrompt,
  id: "beginner-prompt",
  title: "Beginner Prompt",
  difficulty: "beginner",
};

const advancedPrompt: Prompt = {
  ...mockPrompt,
  id: "advanced-prompt",
  title: "Advanced Prompt",
  difficulty: "advanced",
};

// Wrapper with BasketProvider
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <BasketProvider>{children}</BasketProvider>
);

// Mock clipboard API
const mockWriteText = vi.fn().mockResolvedValue(undefined);
Object.defineProperty(navigator, "clipboard", {
  value: {
    writeText: mockWriteText,
  },
  writable: true,
  configurable: true,
});

describe("PromptCard", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockWriteText.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  describe("rendering", () => {
    it("renders prompt title", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("Test Prompt Title")).toBeInTheDocument();
    });

    it("renders prompt description", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText(mockPrompt.description)).toBeInTheDocument();
    });

    it("renders category badge", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("ideation")).toBeInTheDocument();
    });

    it("renders tags (up to 3)", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      // Tags are now displayed without # prefix and limited to 3
      expect(screen.getByText("test")).toBeInTheDocument();
      expect(screen.getByText("mock")).toBeInTheDocument();
      expect(screen.getByText("example")).toBeInTheDocument();
      // 4th and 5th tags should be hidden, showing "+2" instead
      expect(screen.queryByText("vitest")).not.toBeInTheDocument();
      expect(screen.queryByText("extra-tag")).not.toBeInTheDocument();
      expect(screen.getByText("+2")).toBeInTheDocument();
    });

    it("renders estimated tokens when available", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("250 tokens")).toBeInTheDocument();
    });

    it("renders content preview area", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      // Content is shown via TerminalStream (streaming animation).
      // In tests, requestAnimationFrame may not fire, so we verify the container exists.
      const footer = document.querySelector('[data-slot="card-footer"]');
      expect(footer).toBeInTheDocument();
    });
  });

  describe("featured badge", () => {
    it("shows featured badge for featured prompts", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={featuredPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("Featured")).toBeInTheDocument();
    });

    it("does not show featured badge for non-featured prompts", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.queryByText("Featured")).not.toBeInTheDocument();
    });
  });

  describe("difficulty indicators", () => {
    it("shows Beginner for beginner difficulty", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={beginnerPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("Beginner")).toBeInTheDocument();
    });

    it("shows Intermediate for intermediate difficulty", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("Intermediate")).toBeInTheDocument();
    });

    it("shows Advanced for advanced difficulty", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={advancedPrompt} />
        </TestWrapper>
      );

      expect(screen.getByText("Advanced")).toBeInTheDocument();
    });
  });

  describe("copy functionality", () => {
    it("copies the current saved variables and authored defaults without opening a dialog", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onClick = vi.fn();
      const prompt: Prompt = {
        ...mockPrompt,
        content: "Review {{PROJECT}} in {{MODE}} mode.",
        variables: [
          { name: "PROJECT", label: "Project", type: "text", required: true },
          { name: "MODE", label: "Mode", type: "select", options: ["quick", "deep"], default: "deep" },
        ],
      };
      render(<TestWrapper><PromptCard prompt={prompt} onClick={onClick} /></TestWrapper>);
      // Read when clicked, including changes made after this card rendered.
      localStorage.setItem(`jfp-vars-${prompt.id}`, JSON.stringify({ PROJECT: "Live catalog project" }));
      await user.click(screen.getByRole("button", { name: "Copy prompt" }));
      expect(await navigator.clipboard.readText()).toBe("Review Live catalog project in deep mode.");
      expect(onClick).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("hands incomplete templates to the existing modal callback without changing the clipboard", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onClick = vi.fn();
      const onCopy = vi.fn();
      const prompt: Prompt = {
        ...mockPrompt,
        content: "Inspect {{PROJECT}}.",
        variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
      };
      await navigator.clipboard.writeText("Previous clipboard text");
      render(<TestWrapper><PromptCard prompt={prompt} onClick={onClick} onCopy={onCopy} /></TestWrapper>);
      await user.click(screen.getByRole("button", { name: "Copy prompt" }));
      expect(onClick).toHaveBeenCalledExactlyOnceWith(prompt);
      expect(onCopy).not.toHaveBeenCalled();
      expect(await navigator.clipboard.readText()).toBe("Previous clipboard text");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("opens the real editor for a new catalog template and returns focus after preparing and copying", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const prompt: Prompt = {
        ...mockPrompt,
        id: "new-catalog-copy-template",
        title: "New catalog copy template",
        content: "New instructions: inspect {{PROJECT}}.",
        variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
      };
      render(<TestWrapper><PromptCard prompt={prompt} /></TestWrapper>);
      const copyButton = screen.getByRole("button", { name: "Copy prompt" });
      await user.click(copyButton);
      const dialog = await screen.findByRole("dialog", { name: prompt.title });
      fireEvent.change(within(dialog).getByLabelText(/Project/), { target: { value: "Acme" } });
      await user.click(within(dialog).getByRole("button", { name: "Copy Final Prompt" }));
      expect(await navigator.clipboard.readText()).toBe("New instructions: inspect Acme.");
      await user.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(copyButton).toHaveFocus());
      // Closing flushes the draft, so the next quick copy can use it directly.
      await user.click(copyButton);
      expect(await navigator.clipboard.readText()).toBe("New instructions: inspect Acme.");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // Note: Clipboard API testing in happy-dom is limited - we verify the UI feedback instead
    it.skip("copies content to clipboard when copy button clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      const copyButton = screen.getByRole("button", { name: /copy/i });
      await user.click(copyButton);

      expect(mockWriteText).toHaveBeenCalledWith(mockPrompt.content);
    });

    it.skip("shows Copied feedback after copying", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      const copyButton = screen.getByRole("button", { name: /copy/i });
      await user.click(copyButton);

      expect(await screen.findByText(/copied prompt/i)).toBeInTheDocument();
    });

    it("calls onCopy callback when provided", async () => {
      const onCopy = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} onCopy={onCopy} />
        </TestWrapper>
      );

      const copyButton = screen.getByRole("button", { name: /copy prompt/i });
      await user.click(copyButton);

      expect(onCopy).toHaveBeenCalledWith(mockPrompt);
    });
  });

  describe("basket functionality", () => {
    it("shows Save button when not in basket", () => {
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      expect(screen.getByRole("button", { name: /add to basket/i })).toBeInTheDocument();
    });

    it("adds item to basket when Save clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      const saveButton = screen.getByRole("button", { name: /add to basket/i });
      await user.click(saveButton);

      // Should now show disabled state with "Added to basket" label
      expect(screen.getByRole("button", { name: /added to basket/i })).toBeInTheDocument();
    });

    it.skip("removes item from basket when Added clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} />
        </TestWrapper>
      );

      // Add to basket
      const saveButton = screen.getByRole("button", { name: /add to basket/i });
      await user.click(saveButton);

      // Now click Added to remove
      const addedButton = screen.getByRole("button", { name: /added to basket/i });
      await user.click(addedButton);

      // Should show "Add to basket" again
      expect(screen.getByRole("button", { name: /add to basket/i })).toBeInTheDocument();
    });
  });

  describe("click handling", () => {
    it("calls onClick when card is clicked", async () => {
      const onClick = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} onClick={onClick} />
        </TestWrapper>
      );

      // Click on the title (part of the card that isn't a button)
      await user.click(screen.getByText("Test Prompt Title"));

      expect(onClick).toHaveBeenCalledWith(mockPrompt);
    });

    it("opens the prompt using its View link", async () => {
      const onClick = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} onClick={onClick} />
        </TestWrapper>
      );

      const view = screen.getByRole("link", { name: `View ${mockPrompt.title}` });
      expect(view).toHaveAttribute("href", `/prompts/${mockPrompt.id}`);
      await user.click(view);

      expect(onClick).toHaveBeenCalledWith(mockPrompt);
    });

    it("links to the prompt permalink when a recommendation has no modal callback", () => {
      render(<TestWrapper><PromptCard prompt={mockPrompt} /></TestWrapper>);
      expect(screen.getByRole("link", { name: `View ${mockPrompt.title}` }))
        .toHaveAttribute("href", `/prompts/${mockPrompt.id}`);
    });

    it("keeps keyboard activation of Copy and Add to basket independent from View", async () => {
      const onClick = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<TestWrapper><PromptCard prompt={mockPrompt} onClick={onClick} /></TestWrapper>);
      screen.getByRole("button", { name: "Copy prompt" }).focus();
      await user.keyboard("{Enter}");
      expect(await navigator.clipboard.readText()).toBe(mockPrompt.content);
      screen.getByRole("button", { name: "Add to basket" }).focus();
      await user.keyboard(" ");
      expect(screen.getByRole("button", { name: "Added to basket" })).toBeDisabled();
      expect(onClick).not.toHaveBeenCalled();
      screen.getByRole("link", { name: `View ${mockPrompt.title}` }).focus();
      await user.keyboard("{Enter}");
      expect(onClick).toHaveBeenCalledOnce();
    });

    it("copy button does not trigger card onClick", async () => {
      const onClick = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} onClick={onClick} />
        </TestWrapper>
      );

      const copyButton = screen.getByRole("button", { name: /copy prompt/i });
      await user.click(copyButton);

      // onClick should not be called when clicking copy button
      expect(onClick).not.toHaveBeenCalled();
    });

    it("basket button does not trigger card onClick", async () => {
      const onClick = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} onClick={onClick} />
        </TestWrapper>
      );

      const saveButton = screen.getByRole("button", { name: /add to basket/i });
      await user.click(saveButton);

      // onClick should not be called when clicking save button
      expect(onClick).not.toHaveBeenCalled();
    });
  });

  describe("animation", () => {
    it("renders component with index prop for animation", () => {
      // framer-motion animation is applied but inline styles may not be visible in happy-dom
      // Just verify the component renders without error when index is provided
      render(
        <TestWrapper>
          <PromptCard prompt={mockPrompt} index={3} />
        </TestWrapper>
      );

      // Component should render successfully
      expect(screen.getByText("Test Prompt Title")).toBeInTheDocument();
    });
  });
});

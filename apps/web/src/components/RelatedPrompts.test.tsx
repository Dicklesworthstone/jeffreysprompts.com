/**
 * Tests for RelatedPrompts component.
 *
 * Covers: heading, recommendation badge, prompt card rendering,
 * null when no related prompts, subtitle text.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { buildScorerIndex } from "@jeffreysprompts/core/search";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { RelatedPrompts } from "./RelatedPrompts";

const data: Prompt[] = [
  {
    id: "prompt-a", title: "Alpha Prompt", description: "Alpha description",
    category: "workflow", tags: ["ai", "code"], content: "Review the alpha project",
    author: "Test", version: "1.0.0", created: "2026-01-01",
  },
  {
    id: "prompt-b", title: "Beta Prompt", description: "Beta description",
    category: "debugging", tags: ["ai", "debug"], content: "Debug a project",
    author: "Test", version: "1.0.0", created: "2026-01-01",
  },
  {
    id: "prompt-c", title: "Gamma Prompt", description: "Gamma description",
    category: "communication", tags: ["writing"], content: "Write a document",
    author: "Test", version: "1.0.0", created: "2026-01-01",
  },
];

function snapshot(prompts: Prompt[]) {
  return { prompts, promptsMap: new Map(prompts.map((prompt) => [prompt.id, prompt])), scorerIndex: buildScorerIndex(prompts) };
}

let catalog: ReturnType<typeof snapshot>;
vi.mock("@/contexts/registry-context", () => ({ useRegistry: () => catalog }));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("framer-motion", () => ({
  motion: {
    div: ({ children, ...props }: Record<string, unknown>) => {
      const {
        initial,
        animate,
        exit,
        transition,
        layout,
        ...rest
      } = props;
      return <div {...rest}>{children as React.ReactNode}</div>;
    },
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  useReducedMotion: () => false,
}));

vi.mock("./PromptCard", () => ({
  PromptCardPure: ({ prompt }: { prompt: { id: string; title: string } }) => (
    <div data-testid={`card-${prompt.id}`}>{prompt.title}</div>
  ),
}));

vi.mock("@/hooks/use-basket", () => ({
  useBasket: () => ({
    items: [],
    addItem: vi.fn(),
  }),
}));

vi.mock("@/hooks/useAllRatings", () => ({
  useAllRatings: () => ({
    summaries: {},
  }),
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("RelatedPrompts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    catalog = snapshot(data);
  });

  it("renders heading", () => {
    render(<RelatedPrompts promptId="prompt-a" />);
    expect(
      screen.getByRole("heading", { level: 2 })
    ).toHaveTextContent("Related Prompts");
  });

  it("shows subtitle", () => {
    render(<RelatedPrompts promptId="prompt-a" />);
    expect(
      screen.getByText("You might also find these useful")
    ).toBeInTheDocument();
  });

  it("shows recommendation count badge", () => {
    render(<RelatedPrompts promptId="prompt-a" />);
    expect(screen.getByText(/Recommendations/)).toBeInTheDocument();
  });

  it("renders related prompt cards (excludes current prompt)", () => {
    render(<RelatedPrompts promptId="prompt-a" />);
    // Should not show the current prompt
    expect(screen.queryByTestId("card-prompt-a")).not.toBeInTheDocument();
    // Should show related prompts
    expect(screen.getByTestId("card-prompt-b")).toBeInTheDocument();
  });

  it("respects limit prop", () => {
    render(<RelatedPrompts promptId="prompt-a" limit={1} />);
    const cards = screen.getAllByTestId(/^card-/);
    expect(cards).toHaveLength(1);
  });

  it("recomputes recommendations from the current catalog without withdrawn prompts", () => {
    const { rerender } = render(<RelatedPrompts promptId="prompt-a" />);
    expect(screen.getByTestId("card-prompt-b")).toHaveTextContent("Beta Prompt");

    const published = { ...data[1], id: "new-live-prompt", title: "New alpha review" };
    catalog = snapshot([data[0], published]);
    rerender(<RelatedPrompts promptId="prompt-a" />);
    expect(screen.getByTestId("card-new-live-prompt")).toHaveTextContent("New alpha review");
    expect(screen.queryByTestId("card-prompt-b")).not.toBeInTheDocument();
    expect(screen.queryByTestId("card-prompt-c")).not.toBeInTheDocument();

    catalog = snapshot([data[0], { ...published, title: "Updated live review" }]);
    rerender(<RelatedPrompts promptId="prompt-a" />);
    expect(screen.getByTestId("card-new-live-prompt")).toHaveTextContent("Updated live review");
  });

  it("uses refreshed prompt text and scorer data when tags do not overlap", () => {
    const current = { ...data[0], id: "new-search-prompt", title: "Crystalword", description: "", tags: [] };
    const related = { ...data[1], id: "new-related-prompt", title: "Crystalword review", description: "", tags: [] };
    catalog = snapshot([current, related]);
    const { rerender } = render(<RelatedPrompts promptId={current.id} />);
    expect(screen.getByTestId("card-new-related-prompt")).toBeInTheDocument();

    catalog = snapshot([related]);
    rerender(<RelatedPrompts promptId={current.id} />);
    expect(screen.queryByRole("heading", { name: "Related Prompts" })).not.toBeInTheDocument();
  });
});

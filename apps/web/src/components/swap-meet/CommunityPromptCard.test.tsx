import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act , fireEvent} from "@testing-library/react";
import { CommunityPromptCard } from "./CommunityPromptCard";
import { COMMUNITY_BOOKMARK_CHANGE_EVENT, COMMUNITY_BOOKMARK_PREFIX, writeCommunityBookmark } from "@/lib/swap-meet/bookmarks";
import type { RatingSummary } from "@/lib/ratings/rating-store";

vi.mock("framer-motion", () => ({
  motion: {
    div: ({
      children,
      ...props
    }: React.PropsWithChildren<Record<string, unknown>>) => {
       
      const { ...rest } = props;
      return <div {...rest}>{children}</div>;
    },
  },
  AnimatePresence: ({ children }: React.PropsWithChildren) => children,
  useReducedMotion: () => false,
}));

vi.mock("next/image", () => ({
  default: ({ alt, ...props }: Record<string, unknown>) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={alt as string} {...props} />
  ),
}));

vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: vi.fn(() => Promise.resolve({ success: true })),
}));

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
}));

const mockSuccess = vi.fn();
const mockError = vi.fn();

vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({
    success: mockSuccess,
    error: mockError,
  }),
}));

import { copyToClipboard } from "@/lib/clipboard";

const mockPrompt = {
  id: "cp-1",
  title: "Amazing AI Prompt",
  description: "A great prompt for coding tasks",
  content: "You are an expert developer...",
  category: "automation",
  tags: ["coding", "agent", "extra-tag"],
  author: {
    id: "u1",
    username: "johndoe",
    displayName: "John Doe",
    avatarUrl: null,
  },
  stats: {
    rating: 4.5,
    ratingCount: 120,
    views: 2500,
    copies: 340,
  },
  createdAt: new Date().toISOString(),
};
const liveSummary: RatingSummary = {
  contentType: "community-prompt", contentId: mockPrompt.id,
  upvotes: 3, downvotes: 1, total: 4, approvalRate: 75, lastUpdated: null,
};

describe("CommunityPromptCard", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(copyToClipboard).mockResolvedValue({ success: true });
    Object.defineProperty(navigator, "vibrate", {
      value: vi.fn(),
      writable: true,
      configurable: true,
    });
  });

  it("renders prompt title", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    expect(screen.getByText("Amazing AI Prompt")).toBeInTheDocument();
  });

  it("renders author info", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    expect(screen.getByText("John Doe")).toBeInTheDocument();
    expect(screen.getByText("@johndoe")).toBeInTheDocument();
  });

  it("renders description", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    expect(
      screen.getByText("A great prompt for coding tasks")
    ).toBeInTheDocument();
  });

  it("renders category badge", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    expect(screen.getByText("automation")).toBeInTheDocument();
  });

  it("renders up to 2 tags with overflow", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    expect(screen.getByText("coding")).toBeInTheDocument();
    expect(screen.getByText("agent")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
  });

  it("renders confirmed approval and vote counts without the catalog's own rating, views or copies", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} ratingSummary={liveSummary} />);
    expect(screen.getByRole("meter", { name: "75% approval rate from 4 votes" })).toBeInTheDocument();
    expect(screen.queryByText("4.5")).not.toBeInTheDocument();
    expect(screen.queryByText("(120)")).not.toBeInTheDocument();
    expect(screen.queryByText("2.5K")).not.toBeInTheDocument();
  });

  it("distinguishes loading, no votes, and unavailable totals while retaining a confirmed snapshot", () => {
    const view = render(<CommunityPromptCard prompt={mockPrompt as never} ratingSummary={null} ratingsLoading />);
    expect(screen.getByText("Loading votes…")).toBeInTheDocument();
    view.rerender(<CommunityPromptCard prompt={mockPrompt as never} ratingSummary={null} />);
    expect(screen.getByText("No votes yet")).toBeInTheDocument();
    view.rerender(<CommunityPromptCard prompt={mockPrompt as never} ratingSummary={null} ratingsError />);
    expect(screen.getByText("Votes unavailable")).toBeInTheDocument();
    view.rerender(<CommunityPromptCard prompt={mockPrompt as never} ratingSummary={liveSummary} ratingsError />);
    expect(screen.getByRole("meter", { name: "75% approval rate from 4 votes" })).toBeInTheDocument();
    expect(screen.queryByText("4.5")).not.toBeInTheDocument();
  });

  it("labels retained counts when refreshing fails instead of showing the fixture rating", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} ratingSummary={liveSummary} ratingsError />);
    expect(screen.getByRole("meter", { name: "75% approval rate from 4 votes" })).toBeInTheDocument();
    expect(screen.getByText("Last confirmed rating; update unavailable.")).toBeInTheDocument();
    expect(screen.queryByText("4.5")).not.toBeInTheDocument();
  });

  it("shows Featured badge when featured", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} featured />);
    expect(screen.getByText("Featured")).toBeInTheDocument();
  });

  it("calls onClick when card is clicked", () => {
    const onClick = vi.fn();
    render(
      <CommunityPromptCard prompt={mockPrompt as never} onClick={onClick} />
    );
    fireEvent.click(screen.getByTestId("community-prompt-card"));
    expect(onClick).toHaveBeenCalledWith(mockPrompt);
  });

  it("copies content on copy button click", async () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    const copyBtn = screen.getByLabelText("Copy prompt");
    await act(async () => {
      fireEvent.click(copyBtn);
    });
    expect(copyToClipboard).toHaveBeenCalledWith(
      "You are an expert developer..."
    );
  });

  it("saves across remounts and keeps duplicate cards in sync", () => {
    const onClick = vi.fn();
    const card = <CommunityPromptCard prompt={mockPrompt as never} onClick={onClick} />;
    const first = render(card);
    fireEvent.click(screen.getByRole("button", { name: "Save on this device" }));
    expect(onClick).not.toHaveBeenCalled();
    first.unmount();
    render(<>{card}{card}</>);
    const buttons = screen.getAllByRole("button", { name: "Remove from saved prompts" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(screen.getAllByRole("button", { name: "Save on this device" })).toHaveLength(2);
  });

  it("reports storage failure and keeps the prompt unsaved", () => {
    const spy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    try {
      render(<CommunityPromptCard prompt={mockPrompt as never} />);
      fireEvent.click(screen.getByRole("button", { name: "Save on this device" }));
      expect(mockError).toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Save on this device" })).toHaveAttribute("aria-pressed", "false");
    } finally {
      spy.mockRestore();
    }
  });

  it("observes bookmarks written by the offline reader and another tab", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    act(() => {
      writeCommunityBookmark(localStorage, mockPrompt.id, true);
      window.dispatchEvent(new Event(COMMUNITY_BOOKMARK_CHANGE_EVENT));
    });
    expect(screen.getByRole("button", { name: "Remove from saved prompts" })).toHaveAttribute("aria-pressed", "true");
    act(() => {
      writeCommunityBookmark(localStorage, mockPrompt.id, false);
      window.dispatchEvent(new StorageEvent("storage", { key: COMMUNITY_BOOKMARK_PREFIX + mockPrompt.id }));
    });
    expect(screen.getByRole("button", { name: "Save on this device" })).toHaveAttribute("aria-pressed", "false");
    act(() => {
      writeCommunityBookmark(localStorage, mockPrompt.id, true);
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByRole("button", { name: "Remove from saved prompts" })).toHaveAttribute("aria-pressed", "true");
  });

  it("renders content preview", () => {
    render(<CommunityPromptCard prompt={mockPrompt as never} />);
    expect(
      screen.getByText("You are an expert developer...")
    ).toBeInTheDocument();
  });
});

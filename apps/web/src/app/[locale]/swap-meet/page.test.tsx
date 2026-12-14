import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RatingSummary, RatingValue } from "@/lib/ratings/rating-store";
import { communityPrompts } from "@/lib/swap-meet/data";
import { COMMUNITY_BOOKMARK_PREFIX } from "@/lib/swap-meet/bookmarks";
import SwapMeetPage from "./page";
import CommunityPromptDetailPage from "./[id]/page";

const navigation = vi.hoisted(() => ({ id: "comm-2", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: navigation.id }),
  useRouter: () => ({ push: navigation.push }),
}));
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));
vi.mock("@/components/reporting/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

function summary(id: string, upvotes: number, downvotes: number): RatingSummary {
  const total = upvotes + downvotes;
  return {
    contentType: "community-prompt", contentId: id, upvotes, downvotes, total,
    approvalRate: total ? Math.round(upvotes / total * 100) : 0,
    lastUpdated: total ? "2026-12-14T12:00:00Z" : null,
  };
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function bulkResponse(url: URL, summaries: Record<string, RatingSummary>) {
  return json({ summaries, generated_at: "2026-12-14T12:00:00Z", refresh_nonce: url.searchParams.get("_refresh") });
}

function resultCards() {
  return within(screen.getByRole("region", { name: "Community prompt results" })).getAllByTestId("community-prompt-card");
}

function resultTitles() {
  return resultCards().map((card) => within(card).getByRole("heading", { level: 3 }).textContent);
}

async function sortTopRated() {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Sort community prompts" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Top Rated" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  navigation.id = "comm-2";
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("community rating discovery", () => {
  it("uses real votes for Top Rated and keeps a detail-page vote visible after returning to browse", async () => {
    const ratings: Record<string, RatingSummary> = {
      "comm-1": summary("comm-1", 3, 2),
      "comm-2": summary("comm-2", 1, 1),
      "comm-3": summary("comm-3", 0, 1),
    };
    const cached = { ...ratings };
    let userRating: RatingValue | null = null;
    const network = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(String(input), "https://jeffreysprompts.com");
      if (url.pathname === "/api/ratings/summaries") {
        expect(url.searchParams.get("contentType")).toBe("community-prompt");
        // Simulate the public edge cache: only a unique refresh sees the write.
        return bulkResponse(url, url.searchParams.has("_refresh") ? ratings : cached);
      }
      if (url.pathname === "/api/ratings" && options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        expect(body).toEqual({ contentType: "community-prompt", contentId: "comm-2", value: "up" });
        userRating = "up";
        ratings["comm-2"] = summary("comm-2", 2, 1);
        return json({ success: true, rating: { value: userRating }, summary: ratings["comm-2"] });
      }
      if (url.pathname === "/api/ratings" && !options?.method) {
        return json({ summary: ratings["comm-2"], userRating });
      }
      throw new Error("Unexpected request: " + input);
    });
    vi.stubGlobal("fetch", network);
    const prompt = (id: string) => communityPrompts.find((item) => item.id === id)!;
    const browse = render(<SwapMeetPage />);
    await waitFor(() => expect(within(resultCards().find((card) => card.textContent?.includes(prompt("comm-1").title))!)
      .getByRole("meter", { name: "60% approval rate from 5 votes" })).toBeInTheDocument());
    await sortTopRated();
    expect(resultTitles().slice(0, 3)).toEqual([prompt("comm-1").title, prompt("comm-2").title, prompt("comm-3").title]);
    // A 0% prompt with votes still ranks ahead of prompts with no votes.
    expect(within(resultCards()[2]).getByRole("meter", { name: "0% approval rate from 1 votes" })).toBeInTheDocument();
    expect(within(resultCards()[1]).queryByText(prompt("comm-2").stats.rating.toFixed(1))).not.toBeInTheDocument();

    browse.unmount();
    const detail = render(<CommunityPromptDetailPage />);
    await screen.findByRole("meter", { name: "50% approval rate from 2 votes" });
    fireEvent.click(screen.getByRole("button", { name: "Yes, helpful" }));
    await screen.findByRole("meter", { name: "67% approval rate from 3 votes" });
    expect(screen.getByRole("button", { name: "Yes, helpful" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("67% Approval")).toBeInTheDocument();
    detail.unmount();

    render(<SwapMeetPage />);
    await waitFor(() => expect(screen.queryByText("Loading community votes…")).not.toBeInTheDocument());
    await sortTopRated();
    expect(resultTitles().slice(0, 3)).toEqual([prompt("comm-2").title, prompt("comm-1").title, prompt("comm-3").title]);
    expect(within(resultCards()[0]).getByRole("meter", { name: "67% approval rate from 3 votes" })).toBeInTheDocument();
    const bulkQueries = network.mock.calls
      .map(([url]) => new URL(String(url), "https://jeffreysprompts.com"))
      .filter((url) => url.pathname === "/api/ratings/summaries");
    expect(bulkQueries).toHaveLength(3);
    expect(bulkQueries.every((url) => url.searchParams.has("_refresh"))).toBe(true);
    expect(new Set(bulkQueries.map((url) => url.searchParams.get("_refresh"))).size).toBe(3);
  });

  it("keeps confirmed totals during failed writes and removes the final vote only after confirmation", async () => {
    let current = summary("comm-2", 1, 0);
    let userRating: RatingValue | null = "up";
    let finishRemoval!: (response: Response) => void;
    let removals = 0;
    const network = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(String(input), "https://jeffreysprompts.com");
      if (url.pathname === "/api/ratings/summaries") return bulkResponse(url, { "comm-2": current });
      if (options?.method === "DELETE") {
        expect(JSON.parse(String(options.body))).toEqual({ contentType: "community-prompt", contentId: "comm-2" });
        removals++;
        if (removals === 1) return new Promise<Response>((resolve) => { finishRemoval = resolve; });
        current = summary("comm-2", 0, 0);
        userRating = null;
        return json({ success: true, rating: null, summary: current });
      }
      if (url.pathname === "/api/ratings" && !options?.method) return json({ summary: current, userRating });
      throw new Error("Unexpected request: " + input);
    });
    vi.stubGlobal("fetch", network);
    render(<CommunityPromptDetailPage />);
    await screen.findByRole("meter", { name: "100% approval rate from 1 votes" });
    const helpful = screen.getByRole("button", { name: "Yes, helpful" });
    fireEvent.click(helpful);
    expect(helpful).toBeDisabled();
    expect(screen.getByRole("meter", { name: "100% approval rate from 1 votes" })).toBeInTheDocument();
    await act(async () => finishRemoval(json({ error: "Ratings are temporarily unavailable." }, 503)));
    expect(await screen.findByRole("button", { name: "Reload ratings" })).toBeEnabled();
    expect(helpful).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("meter", { name: "100% approval rate from 1 votes" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reload ratings" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reload ratings" })).not.toBeInTheDocument());
    fireEvent.click(helpful);
    await waitFor(() => expect(helpful).toHaveAttribute("aria-pressed", "false"));
    expect(screen.queryByRole("meter", { name: "100% approval rate from 1 votes" })).not.toBeInTheDocument();
    expect(screen.getAllByText("No votes yet").length).toBeGreaterThan(0);
    expect(removals).toBe(2);
  });

  it("distinguishes pending, unavailable, and empty snapshots and keeps bookmarks usable while retrying", async () => {
    let finishRead!: (response: Response) => void;
    const network = vi.fn<(input: string | URL | Request) => Promise<Response>>()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finishRead = resolve; }))
      .mockImplementation(async (input) => bulkResponse(new URL(String(input), "https://jeffreysprompts.com"), {}));
    vi.stubGlobal("fetch", network);
    render(<SwapMeetPage />);
    expect(screen.getByText("Loading community votes…")).toBeInTheDocument();
    expect(screen.queryByText("No votes yet")).not.toBeInTheDocument();
    expect(within(resultCards()[0]).getByText("Loading votes…")).toBeInTheDocument();
    await act(async () => finishRead(json({ error: "Unavailable" }, 503)));
    expect(screen.getByRole("alert")).toHaveTextContent("Community votes could not be refreshed");
    const firstTitle = within(resultCards()[0]).getByRole("heading", { level: 3 }).textContent;
    const firstId = communityPrompts.find((prompt) => prompt.title === firstTitle)!.id;
    expect(within(resultCards()[0]).getByText("Votes unavailable")).toBeInTheDocument();
    fireEvent.click(within(resultCards()[0]).getByRole("button", { name: "Save on this device" }));
    expect(localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + firstId)).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Retry ratings" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(within(resultCards()[0]).getByText("No votes yet")).toBeInTheDocument();
    expect(within(resultCards()[0]).getByRole("button", { name: "Remove from saved prompts" })).toHaveAttribute("aria-pressed", "true");
    expect(network).toHaveBeenCalledTimes(2);
  });
});


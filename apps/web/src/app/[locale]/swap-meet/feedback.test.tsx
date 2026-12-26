import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SwapMeetPage from "./page";
import CommunityPromptDetailPage from "./[id]/page";
import { GET as summariesGET } from "@/app/api/ratings/summaries/route";
import { GET as ratingGET, POST as ratingPOST, DELETE as ratingDELETE } from "@/app/api/ratings/route";
import { GET as reviewsGET, POST as reviewPOST } from "@/app/api/reviews/route";
import { GET as reviewVoteGET } from "@/app/api/reviews/[id]/vote/route";
import { getRatingSummary, submitRating } from "@/lib/ratings/rating-store";
import { getReviewSummary } from "@/lib/reviews/review-repository";
import { getCommunityPrompt } from "@/lib/swap-meet/data";
import { USER_ID_COOKIE_NAME } from "@/lib/user-id";

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "comm-2" }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

let cookie: string | undefined;
let unavailable = false;
let clientNumber = 80;
const target = { contentType: "community-prompt" as const, contentId: "comm-2" };

// Exercise the real UI hooks, signed identity, route handlers and repositories.
// Only replace browser HTTP transport; vote totals are never mocked.
async function transport(url: string, init: RequestInit = {}) {
  const address = new URL(url, "http://localhost");
  if (unavailable && address.pathname.startsWith("/api/ratings")) {
    return Response.json({ error: "Ratings are temporarily unavailable. Please try again later." }, { status: 503 });
  }
  const headers = new Headers(init.headers);
  headers.set("x-vercel-forwarded-for", `198.51.100.${clientNumber}`);
  headers.set("user-agent", "CommunityFeedbackTest/1");
  if (cookie) headers.set("cookie", `${USER_ID_COOKIE_NAME}=${cookie}`);
  const request = new NextRequest(address, {
    method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: init.body }),
  });
  if (cookie) request.cookies.set(USER_ID_COOKIE_NAME, cookie);

  let response;
  if (address.pathname === "/api/ratings/summaries") response = await summariesGET(request);
  else if (address.pathname === "/api/ratings") {
    response = await (request.method === "POST" ? ratingPOST : request.method === "DELETE" ? ratingDELETE : ratingGET)(request);
  } else if (address.pathname === "/api/reviews") {
    response = await (request.method === "POST" ? reviewPOST : reviewsGET)(request);
  } else {
    const match = address.pathname.match(/^\/api\/reviews\/(.+)\/vote$/);
    if (!match || request.method !== "GET") throw new Error(`Unexpected request: ${request.method} ${url}`);
    response = await reviewVoteGET(request, { params: Promise.resolve({ id: decodeURIComponent(match[1]) }) });
  }
  cookie = response.cookies.get(USER_ID_COOKIE_NAME)?.value ?? cookie;
  return response;
}

beforeEach(() => {
  cookie = undefined;
  unavailable = false;
  clientNumber++;
  localStorage.clear();
  const stores = globalThis as unknown as Record<string, unknown>;
  for (const key of ["__jfp_rating_store__", "__jfp_review_store__", "__jfp_moderation_action_store__"]) delete stores[key];
  vi.stubEnv("NODE_ENV", "test");
  vi.stubGlobal("fetch", vi.fn(transport));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function cards() {
  return within(screen.getByRole("region", { name: "Community prompt results" })).getAllByTestId("community-prompt-card");
}

async function chooseTopRated() {
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Top Rated" }));
}

describe("community feedback across discovery and detail", () => {
  it("uses persisted counts and updates top-rated cards when a reader votes, changes and removes a vote", async () => {
    await submitRating({ contentType: "community-prompt", contentId: "comm-3", userId: "reader-a", value: "up" });
    await submitRating({ contentType: "community-prompt", contentId: "comm-3", userId: "reader-b", value: "down" });
    // An equal ID in another rating namespace must not contribute to community totals.
    await submitRating({ contentType: "prompt", contentId: "comm-2", userId: "curated-reader", value: "up" });
    const browse = render(<SwapMeetPage />);
    await waitFor(() => expect(screen.getAllByRole("meter", { name: "50% approval rate from 2 votes" }).length).toBeGreaterThan(0));
    await chooseTopRated();
    expect(within(cards()[0]).getByText(getCommunityPrompt("comm-3")!.title)).toBeInTheDocument();
    expect(screen.queryByText("4.9")).not.toBeInTheDocument();

    const detail = render(<CommunityPromptDetailPage />);
    const detailView = within(detail.container);
    await waitFor(() => expect(detailView.getByRole("button", { name: "Yes, helpful" })).toBeEnabled());
    fireEvent.click(detailView.getByRole("button", { name: "Yes, helpful" }));
    await waitFor(() => expect(within(cards()[0]).getByRole("meter", { name: "100% approval rate from 1 votes" })).toBeInTheDocument());
    expect(within(cards()[0]).getByText(getCommunityPrompt("comm-2")!.title)).toBeInTheDocument();
    expect(detailView.getByText("100% Approval")).toBeInTheDocument();

    fireEvent.click(detailView.getByRole("button", { name: "Not helpful" }));
    await waitFor(() => expect(detailView.getByText("0% Approval")).toBeInTheDocument());
    expect(within(cards()[0]).getByText(getCommunityPrompt("comm-3")!.title)).toBeInTheDocument();
    const story = cards().find(card => within(card).queryByText(getCommunityPrompt("comm-2")!.title))!;
    expect(within(story).getByRole("meter", { name: "0% approval rate from 1 votes" })).toBeInTheDocument();

    fireEvent.click(detailView.getByRole("button", { name: "Not helpful" }));
    await waitFor(() => expect(within(story).getByText("No votes yet")).toBeInTheDocument());
    expect(await getRatingSummary(target)).toMatchObject({ total: 0, upvotes: 0, downvotes: 0 });
    detail.unmount();
    browse.unmount();

    render(<SwapMeetPage />);
    await waitFor(() => expect(screen.queryByText("Loading community votes…")).not.toBeInTheDocument());
    const returnedStory = cards().find(card => within(card).queryByText(getCommunityPrompt("comm-2")!.title))!;
    expect(within(returnedStory).getByText("No votes yet")).toBeInTheDocument();
  });

  it("mentions no votes and asks for none on a site without storage", () => {
    vi.stubEnv("JFP_NO_STORAGE", "1");
    render(<SwapMeetPage />);
    expect(cards().length).toBeGreaterThan(0);
    const detail = within(render(<CommunityPromptDetailPage />).container);
    expect(detail.getByRole("button", { name: "Report this content" })).toBeInTheDocument();
    expect(detail.queryByRole("button", { name: "Yes, helpful" })).not.toBeInTheDocument();
    expect(screen.queryByText(/votes/i)).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows unavailable feedback without inventing zero votes, then recovers on retry", async () => {
    unavailable = true;
    render(<SwapMeetPage />);
    await screen.findByRole("button", { name: "Retry ratings" });
    expect(screen.getAllByText("Votes unavailable").length).toBeGreaterThan(0);
    expect(screen.queryByText("No votes yet")).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    expect(await screen.findByRole("option", { name: "Top Rated" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    unavailable = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry ratings" }));
    await waitFor(() => expect(screen.queryByText("Votes unavailable")).not.toBeInTheDocument());
    expect(screen.getAllByText("No votes yet").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Retry ratings" })).not.toBeInTheDocument();
  });

  it("keeps known counts during an outage and refreshes feedback when the reader returns", async () => {
    await submitRating({ ...target, userId: "other-reader", value: "up" });
    render(<SwapMeetPage />);
    await screen.findByRole("meter", { name: "100% approval rate from 1 votes" });
    unavailable = true;
    act(() => window.dispatchEvent(new Event("focus")));
    await screen.findByRole("button", { name: "Retry ratings" });
    expect(screen.getByRole("meter", { name: "100% approval rate from 1 votes" })).toBeInTheDocument();
    expect(screen.getByText("Last confirmed rating; update unavailable.")).toBeInTheDocument();
    await submitRating({ ...target, userId: "other-reader", value: "down" });
    unavailable = false;
    act(() => window.dispatchEvent(new Event("online")));
    await screen.findByRole("meter", { name: "0% approval rate from 1 votes" });
    expect(screen.queryByRole("button", { name: "Retry ratings" })).not.toBeInTheDocument();
  });

  it("lets a community reader publish and revisit a written review in the correct namespace", async () => {
    const detail = render(<CommunityPromptDetailPage />);
    const reviews = within(screen.getByRole("region", { name: "Community prompt reviews" }));
    fireEvent.click((await reviews.findAllByRole("button", { name: "Write a review" }))[0]);
    await waitFor(() => expect(reviews.getByRole("button", { name: "Recommend this prompt" })).toBeEnabled());
    fireEvent.click(reviews.getByRole("button", { name: "Recommend this prompt" }));
    fireEvent.change(reviews.getByRole("textbox", { name: "Your review" }), {
      target: { value: "The character and setting inputs made this story prompt useful." },
    });
    fireEvent.click(reviews.getByRole("button", { name: "Submit" }));
    await reviews.findByText("The character and setting inputs made this story prompt useful.");
    expect(await getReviewSummary(target)).toMatchObject({ totalReviews: 1 });
    expect(await getReviewSummary({ ...target, contentType: "prompt" })).toMatchObject({ totalReviews: 0 });
    detail.unmount();
    render(<CommunityPromptDetailPage />);
    await screen.findByText("The character and setting inputs made this story prompt useful.");
    expect(screen.queryByRole("button", { name: "Write a review" })).not.toBeInTheDocument();
  });
});

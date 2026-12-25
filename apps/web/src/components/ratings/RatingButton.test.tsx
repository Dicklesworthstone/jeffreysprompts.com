import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { NextRequest } from "next/server";
import { RatingButton } from "./RatingButton";
import { RatingDisplay } from "./RatingDisplay";
import { useAllRatings } from "@/hooks/useAllRatings";
import { DELETE, GET, POST } from "@/app/api/ratings/route";
import { GET as GET_SUMMARIES } from "@/app/api/ratings/summaries/route";
import { USER_ID_COOKIE_NAME } from "@/lib/user-id";
import {
  setFetchMock,
  mockFetchSuccess,
  fixtures,
} from "@/test-utils/fetch-fixtures";

// Mock framer-motion to avoid animation issues in tests
vi.mock("framer-motion", () => ({
  motion: {
    div: ({ children, ...props }: React.HTMLProps<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => false,
}));

const { ratingGetResponse, ratingSummary } = fixtures;

function response(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { "Content-Type": "application/json" },
  });
}

describe("RatingButton", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("renders upvote and downvote buttons", async () => {
    setFetchMock(mockFetchSuccess(ratingGetResponse));
    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);

    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());

    expect(screen.getByLabelText("Upvote")).toBeInTheDocument();
    expect(screen.getByLabelText("Downvote")).toBeInTheDocument();
  });

  it("displays vote counts when showCount is true", async () => {
    setFetchMock(mockFetchSuccess(ratingGetResponse));
    render(<RatingButton contentType="prompt" contentId="idea-wizard" showCount />);

    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());

    expect(screen.getByText(String(ratingSummary.upvotes))).toBeInTheDocument();
    expect(screen.getByText(String(ratingSummary.downvotes))).toBeInTheDocument();
  });

  it("calls rate function when upvote is clicked", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      .mockResolvedValueOnce(response({ ...fixtures.ratingPostResponse, success: true }));
    setFetchMock(fetchMock);
    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);

    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());

    fireEvent.click(screen.getByLabelText("Upvote"));

    await waitFor(() => {
      const postCalls = fetchMock.mock.calls.filter(
        (c: unknown[]) => (c[1] as RequestInit | undefined)?.method === "POST"
      );
      expect(postCalls).toHaveLength(1);
      const body = JSON.parse((postCalls[0][1] as RequestInit).body as string);
      expect(body.value).toBe("up");
    });
    await waitFor(() => expect(screen.getByLabelText("Remove upvote")).toHaveAttribute("aria-pressed", "true"));
  });

  it("calls rate function when downvote is clicked", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(ratingGetResponse))
      .mockResolvedValueOnce(response({
        success: true, rating: { value: "down" },
        summary: { ...ratingSummary, downvotes: 2, total: 7, approvalRate: 71 },
      }));
    setFetchMock(fetchMock);
    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);

    await waitFor(() => expect(screen.getByLabelText("Downvote")).toBeEnabled());

    fireEvent.click(screen.getByLabelText("Downvote"));

    await waitFor(() => {
      const postCalls = fetchMock.mock.calls.filter(
        (c: unknown[]) => (c[1] as RequestInit | undefined)?.method === "POST"
      );
      expect(postCalls).toHaveLength(1);
      const body = JSON.parse((postCalls[0][1] as RequestInit).body as string);
      expect(body.value).toBe("down");
    });
    await waitFor(() => expect(screen.getByLabelText("Remove downvote")).toHaveAttribute("aria-pressed", "true"));
  });

  it("applies correct size class for sm variant", async () => {
    setFetchMock(mockFetchSuccess(ratingGetResponse));
    render(<RatingButton contentType="prompt" contentId="idea-wizard" size="sm" />);

    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());

    const upvoteButton = screen.getByLabelText("Upvote");
    expect(upvoteButton).toHaveClass("h-8", "w-8");
  });

  it("removes the current vote when its selected button is clicked", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ ...ratingGetResponse, userRating: "up" }))
      .mockResolvedValueOnce(response({
        success: true, rating: null,
        summary: { ...ratingSummary, upvotes: 4, total: 5, approvalRate: 80 },
      }));
    setFetchMock(fetchMock);
    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);
    await waitFor(() => expect(screen.getByLabelText("Remove upvote")).toBeEnabled());
    fireEvent.click(screen.getByLabelText("Remove upvote"));
    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());
    expect(screen.getByLabelText("Upvote")).toHaveAttribute("aria-pressed", "false");
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: "DELETE" });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ contentType: "prompt", contentId: "idea-wizard" });
    expect(screen.getByText("4")).toBeInTheDocument();
  });

  it("shows a failed removal without pretending the vote was withdrawn", async () => {
    setFetchMock(vi.fn()
      .mockResolvedValueOnce(response({ ...ratingGetResponse, userRating: "up" }))
      .mockResolvedValueOnce(response({ error: "Rating storage unavailable. Please retry." }, 503)));
    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);
    await waitFor(() => expect(screen.getByLabelText("Remove upvote")).toBeEnabled());
    fireEvent.click(screen.getByLabelText("Remove upvote"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Rating storage unavailable");
    expect(screen.getByLabelText("Remove upvote")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Remove upvote")).toHaveAttribute("aria-describedby", alert.id);
    expect(screen.getByRole("button", { name: "Reload ratings" })).toBeEnabled();
  });

  it("reloads a failed read before allowing an unknown vote to be changed", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ error: "Ratings are temporarily unavailable." }, 503))
      .mockResolvedValueOnce(response({ ...ratingGetResponse, userRating: "down" }));
    setFetchMock(fetchMock);
    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("temporarily unavailable");
    expect(screen.getByLabelText("Upvote")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reload ratings" }));
    await waitFor(() => expect(screen.getByLabelText("Remove downvote")).toBeEnabled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls[1][0]).toContain("/api/ratings?");
    expect(fetchMock.mock.calls[1][1].method).toBeUndefined();
  });

  it("shows nothing where the real route has no storage for votes", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    // The store picks its storage once, when it loads.
    vi.resetModules();
    const production = await import("@/app/api/ratings/route");
    setFetchMock(vi.fn(async (url: string) => production.GET(new NextRequest(new URL(url, "http://localhost")))));
    const { container } = render(<RatingButton contentType="prompt" contentId="idea-wizard" />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  }, 20_000);

  it("keeps separate display, button, and catalog consumers current through the real signed-cookie API lifecycle", async () => {
    (globalThis as unknown as Record<string, unknown>)["__jfp_rating_store__"] = undefined;
    let signedCookie: string | undefined;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (signedCookie) headers.set("cookie", `${USER_ID_COOKIE_NAME}=${signedCookie}`);
      const request = new NextRequest(new URL(url, "http://localhost"), {
        method: init?.method ?? "GET", headers,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
        signal: init?.signal ?? undefined,
      });
      // Match browser cookie forwarding; happy-dom does not populate Next's
      // cookie collection from its Headers implementation in this adapter.
      if (signedCookie) request.cookies.set(USER_ID_COOKIE_NAME, signedCookie);
      const reply = url.startsWith("/api/ratings/summaries") ? await GET_SUMMARIES(request)
        : init?.method === "POST" ? await POST(request)
        : init?.method === "DELETE" ? await DELETE(request) : await GET(request);
      signedCookie = reply.cookies.get(USER_ID_COOKIE_NAME)?.value ?? signedCookie;
      return reply;
    });
    setFetchMock(fetchMock);
    function CatalogSummary() {
      const { getRating } = useAllRatings();
      return <output data-testid="catalog-approval">{getRating("idea-wizard")?.approvalRate ?? "unrated"}</output>;
    }
    const { unmount } = render(<>
      <RatingDisplay contentType="prompt" contentId="idea-wizard" variant="detailed" />
      <RatingButton contentType="prompt" contentId="idea-wizard" />
      <CatalogSummary />
    </>);
    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Upvote"));
    await waitFor(() => expect(screen.getByLabelText("Remove upvote")).toBeEnabled());
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByTestId("catalog-approval")).toHaveTextContent("100");
    expect(signedCookie).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Downvote"));
    await waitFor(() => expect(screen.getByLabelText("Remove downvote")).toBeEnabled());
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "0");
    expect(screen.getByTestId("catalog-approval")).toHaveTextContent("0");
    fireEvent.click(screen.getByLabelText("Remove downvote"));
    await waitFor(() => expect(screen.getByLabelText("Downvote")).toBeEnabled());
    expect(screen.getByLabelText("Downvote")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
    expect(screen.getByTestId("catalog-approval")).toHaveTextContent("unrated");
    unmount();

    render(<RatingButton contentType="prompt" contentId="idea-wizard" />);
    await waitFor(() => expect(screen.getByLabelText("Upvote")).toBeEnabled());
    expect(screen.getByLabelText("Upvote")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByLabelText("Downvote")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET"))
      .toEqual(["GET", "GET", "GET", "POST", "POST", "DELETE", "GET"]);
  });
});

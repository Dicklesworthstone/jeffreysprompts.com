import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AdminDashboardData } from "@/lib/admin/dashboard";
import AdminDashboardPage from "./page";

const { locale } = vi.hoisted(() => ({ locale: { value: "en" } }));
vi.mock("next-intl", () => ({ useLocale: () => locale.value }));

const TOKEN = "test-dashboard-token";
const STORAGE_KEY = "jfp_admin_token_v1";
const initialData: AdminDashboardData = {
  status: "ok", generatedAt: "2026-12-01T12:00:00.000Z",
  catalog: { prompts: 18, bundles: 2, workflows: 3 },
  queues: {
    reports: { status: "available", data: {
      counts: { pending: 3, reviewed: 1, actioned: 2, dismissed: 1 },
      recent: [{ id: "report-1", title: "Possible duplicate instructions", contentType: "prompt", reason: "Spam or misleading content", priority: "high", createdAt: "2026-12-01T11:00:00.000Z" }],
    } },
    reviews: { status: "available", data: {
      pending: 2,
      oldest: [{ contentId: "idea-wizard", contentType: "prompt", title: "The Idea Wizard", reportedAt: "2026-12-01T09:00:00.000Z" }],
    } },
    support: { status: "available", data: {
      counts: { open: 4, pending: 2, resolved: 1, closed: 0 },
      recent: [{ ticketNumber: "SUP-20261201-1234", subject: "Workflow export fails", status: "open", priority: "high", updatedAt: "2026-12-01T11:30:00.000Z" }],
    } },
  },
};
let data: AdminDashboardData;
let fetchMock: ReturnType<typeof vi.fn>;
function auth(init?: RequestInit) { return new Headers(init?.headers).get("x-jfp-admin-token"); }
async function defaultFetch(input: RequestInfo | URL, init?: RequestInit) {
  if (String(input) !== "/api/admin/stats") throw new Error("Unexpected dashboard request");
  return auth(init) === TOKEN ? Response.json(data) : Response.json({ error: "unauthorized" }, { status: 401 });
}

beforeEach(() => {
  window.sessionStorage.clear();
  locale.value = "en";
  data = structuredClone(initialData);
  fetchMock = vi.fn(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe("admin operations dashboard", () => {
  it("requires explicit token application before showing real queues, and stores access for this tab", async () => {
    render(<AdminDashboardPage />);
    await screen.findByText("Enter a valid administrator token to load the dashboard.");
    expect(screen.queryByText("Possible duplicate instructions")).not.toBeInTheDocument();
    const beforeTyping = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: `  ${TOKEN}  ` } });
    expect(fetchMock).toHaveBeenCalledTimes(beforeTyping);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    await screen.findByText("Possible duplicate instructions");
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(TOKEN);
    expect(screen.getByText("Workflow export fails")).toBeInTheDocument();
    expect(screen.getByText("3 pending · 4 processed")).toBeInTheDocument();
    expect(screen.queryByText("Total Users")).not.toBeInTheDocument();
    expect(screen.queryByText("Active Subscribers")).not.toBeInTheDocument();
    for (const [url, init] of fetchMock.mock.calls.slice(beforeTyping)) {
      expect(auth(init)).toBe(TOKEN);
      expect(init.cache).toBe("no-store");
      expect(String(url)).not.toContain(TOKEN);
    }
  });

  it("reuses saved access and sends operators to locale-aware working queues", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    locale.value = "es";
    render(<AdminDashboardPage />);
    await screen.findByText("Possible duplicate instructions");
    expect(screen.getByRole("link", { name: "Open moderation queue" })).toHaveAttribute("href", "/es/admin/moderation#content-report-moderation-heading");
    expect(screen.getByRole("link", { name: "Open review moderation" })).toHaveAttribute("href", "/es/admin/moderation#written-review-moderation-heading");
    expect(screen.getByRole("link", { name: "Open support inbox" })).toHaveAttribute("href", "/es/admin/tickets");
    expect(screen.getByRole("link", { name: "2 Bundles" })).toHaveAttribute("href", "/es/bundles");
    const openTickets = screen.getByRole("heading", { name: "Open support tickets" }).parentElement!;
    expect(within(openTickets).getByText("6")).toBeInTheDocument();
  });

  it("refreshes queue counts and the snapshot timestamp after an operator handles an item", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    render(<AdminDashboardPage />);
    await screen.findByText("Possible duplicate instructions");
    data.generatedAt = "2026-12-01T13:00:00.000Z";
    data.queues.reports = { status: "available", data: { counts: { pending: 0, reviewed: 1, actioned: 5, dismissed: 1 }, recent: [] } };
    fireEvent.click(screen.getByRole("button", { name: "Refresh dashboard" }));
    await screen.findByText("No content reports are waiting for review.");
    expect(screen.queryByText("Possible duplicate instructions")).not.toBeInTheDocument();
    expect(screen.getByText("0 pending · 7 processed")).toBeInTheDocument();
    expect(document.querySelector('time[datetime="2026-12-01T13:00:00.000Z"]')).not.toBeNull();
  });

  it("keeps healthy queues visible and marks failed sources unavailable rather than empty", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    data.status = "degraded";
    data.queues.reviews = { status: "unavailable", data: null };
    render(<AdminDashboardPage />);
    await screen.findByText("Some queues are temporarily unavailable. Available counts are shown below; refresh to try again.");
    expect(screen.getByText("Possible duplicate instructions")).toBeInTheDocument();
    expect(screen.getByText("Workflow export fails")).toBeInTheDocument();
    const reviews = within(screen.getByRole("region", { name: "Review moderation" }));
    expect(reviews.getByText("Unavailable")).toBeInTheDocument();
    expect(reviews.getByText("This queue could not be loaded. Refresh to try again.")).toBeInTheDocument();
    expect(reviews.queryByText("No written reviews are waiting for moderation.")).not.toBeInTheDocument();
  });

  it("recovers from a failed request through refresh without retaining stale counts", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    render(<AdminDashboardPage />);
    await screen.findByText("Workflow export fails");
    fetchMock.mockRejectedValueOnce(new Error("private transport error"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh dashboard" }));
    await screen.findByText("Unable to load the dashboard. Please try again.");
    expect(screen.queryByText("Workflow export fails")).not.toBeInTheDocument();
    expect(screen.queryByText("private transport error")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh dashboard" }));
    await screen.findByText("Workflow export fails");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("clears private data on logout and ignores an old authorized response that finishes later", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    render(<AdminDashboardPage />);
    await screen.findByText("Possible duplicate instructions");
    let resolveStale!: (response: Response) => void;
    const stale = new Promise<Response>(resolve => { resolveStale = resolve; });
    fetchMock.mockReturnValueOnce(stale);
    fireEvent.click(screen.getByRole("button", { name: "Refresh dashboard" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const oldSignal = fetchMock.mock.calls[1][1].signal as AbortSignal;
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    expect(screen.queryByText("Possible duplicate instructions")).not.toBeInTheDocument();
    expect(oldSignal.aborted).toBe(true);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    await screen.findByText("Enter a valid administrator token to load the dashboard.");
    await act(async () => { resolveStale(Response.json(initialData)); await stale; });
    expect(screen.queryByText("Possible duplicate instructions")).not.toBeInTheDocument();
    expect(screen.queryByText("Workflow export fails")).not.toBeInTheDocument();
  });

  it("rejects an invalid snapshot and gives a retryable error rather than rendering fake metrics", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    fetchMock.mockResolvedValueOnce(Response.json({ totalUsers: 1234, mrr: 3420, pendingModeration: 12 }));
    render(<AdminDashboardPage />);
    await screen.findByText("Unable to load the dashboard. Please try again.");
    expect(screen.queryByRole("heading", { name: "Catalog prompts" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh dashboard" })).toBeEnabled();
  });
});

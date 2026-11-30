import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AdminModerationPage from "./page";

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(), toastSuccess: vi.fn(),
}));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ error: toastError, success: toastSuccess }),
}));
vi.mock("next-intl", () => ({ useLocale: () => "en" }));

const token = "test-moderation-token";
const storageKey = "jfp_admin_token_v1";
const review = {
  id: "review:prompt:idea-wizard:author",
  contentType: "prompt", contentId: "idea-wizard", displayName: "Reviewer",
  rating: "up", content: "A useful review under moderation.",
  createdAt: "2026-01-01T10:00:00.000Z", updatedAt: "2026-01-02T10:00:00.000Z",
  helpfulCount: 3, notHelpfulCount: 1,
  report: { reason: "Please investigate this review.", createdAt: "2026-01-03T10:00:00.000Z" },
};
const contentReport = {
  id: "content-report-1", contentType: "prompt", contentId: "idea-wizard",
  contentTitle: "Reported prompt", reason: "spam", reasonLabel: "Spam",
  details: "Please review this prompt.", status: "pending", createdAt: review.createdAt,
};
let reviews: typeof review[];
let genericReports: typeof contentReport[];
let permissions: { canRestore: boolean; canRemove: boolean };
let fetchMock: ReturnType<typeof vi.fn>;

function queue(page = 1, total = reviews.length, totalPages = Math.ceil(total / 20)) {
  return { success: true, reviews, pagination: { page, limit: 20, total, totalPages }, permissions };
}
function reports() {
  return {
    reports: genericReports,
    stats: { pending: genericReports.length, reviewed: 0, actioned: 0, dismissed: 0 },
    pagination: { page: 1, limit: 20, total: genericReports.length, totalPages: 1 },
  };
}
function pathOf(input: RequestInfo | URL) {
  return new URL(String(input), "http://localhost").pathname;
}
function authorization(init?: RequestInit) {
  return new Headers(init?.headers).get("x-jfp-admin-token");
}
function patchCalls() {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
}
async function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (authorization(init) !== token) return Response.json({ error: "unauthorized" }, { status: 401 });
  const path = pathOf(input);
  if (path === "/api/admin/reports") return Response.json(init?.method === "PUT" ? { success: true } : reports());
  if (path === "/api/admin/moderation/bulk-action") return Response.json({ summary: { total: 1, succeeded: 1 } });
  if (path === "/api/admin/reviews") return Response.json(queue());
  if (path.startsWith("/api/admin/reviews/") && init?.method === "PATCH") {
    reviews = [];
    return Response.json({ success: true });
  }
  throw new Error("Unexpected moderation request: " + String(input));
}

beforeEach(() => {
  window.sessionStorage.clear();
  reviews = [{ ...review, report: { ...review.report } }];
  genericReports = [];
  permissions = { canRestore: true, canRemove: true };
  toastError.mockClear();
  toastSuccess.mockClear();
  fetchMock = vi.fn(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("moderation operator flows", () => {
  it("uses the existing session token for both queues and existing single/bulk actions", async () => {
    window.sessionStorage.setItem(storageKey, token);
    genericReports = [contentReport];
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    await screen.findByText(contentReport.contentTitle);
    expect(fetchMock.mock.calls.every(([, init]) => authorization(init) === token)).toBe(true);
    expect(screen.getByRole("link", { name: review.contentId })).toHaveAttribute("href", "/prompts/idea-wizard");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) =>
      pathOf(url) === "/api/admin/reports" && init?.method === "PUT" && authorization(init) === token
    )).toBe(true));
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).not.toBeDisabled());

    fireEvent.click(screen.getByTitle("Select all pending"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss All" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm dismiss" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) =>
      pathOf(url) === "/api/admin/moderation/bulk-action" && authorization(init) === token
    )).toBe(true));
  });

  it("applies a token explicitly instead of sending partial tokens while typing", async () => {
    render(<AdminModerationPage />);
    await screen.findByText("Enter a valid administrator token above to load the review queue.");
    const callsBeforeTyping = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: "  " + token + "  " } });
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeTyping);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    await screen.findByText(review.content);
    expect(window.sessionStorage.getItem(storageKey)).toBe(token);

    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token above to load the review queue.");
    expect(screen.queryByText(review.content)).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(screen.getByLabelText("Admin token")).toHaveValue("");
  });

  it("restores the exact review version and reloads the queue after success", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    fireEvent.click(screen.getByRole("button", { name: "Restore review" }));
    await screen.findByText("No reported written reviews are waiting for a decision.");
    expect(patchCalls()).toHaveLength(1);
    const [url, init] = patchCalls()[0];
    expect(pathOf(url)).toBe("/api/admin/reviews/" + encodeURIComponent(review.id));
    expect(authorization(init)).toBe(token);
    expect(JSON.parse(String(init.body))).toEqual({
      action: "restore", expectedUpdatedAt: review.updatedAt, expectedReportedAt: review.report.createdAt,
    });
    expect(toastSuccess).toHaveBeenCalledWith("Review restored", "The review is visible to readers again.");
  });

  it("requires confirmation for permanent removal and respects read-only roles", async () => {
    window.sessionStorage.setItem(storageKey, token);
    permissions = { canRestore: false, canRemove: false };
    const view = render(<AdminModerationPage />);
    await screen.findByText(review.content);
    expect(screen.getByRole("button", { name: "Restore review" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove review" })).toBeDisabled();
    expect(patchCalls()).toHaveLength(0);
    view.unmount();

    permissions = { canRestore: true, canRemove: true };
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    fireEvent.click(screen.getByRole("button", { name: "Remove review" }));
    expect(patchCalls()).toHaveLength(0);
    expect(screen.getByText("Permanently remove this review and its votes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
    await screen.findByText("No reported written reviews are waiting for a decision.");
    expect(JSON.parse(String(patchCalls()[0][1].body)).action).toBe("remove");
  });

  it("refreshes a changed review before allowing a new moderation decision", async () => {
    window.sessionStorage.setItem(storageKey, token);
    let attempts = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH" && attempts++ === 0) {
        reviews = [{ ...review, content: "The author changed this review.", updatedAt: "2026-01-04T10:00:00.000Z" }];
        return Response.json({ error: "conflict" }, { status: 409 });
      }
      return defaultFetch(input, init);
    });
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    fireEvent.click(screen.getByRole("button", { name: "Restore review" }));
    await screen.findByText("The author changed this review.");
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("Review changed", expect.any(String));
    await waitFor(() => expect(screen.getByRole("button", { name: "Restore review" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Restore review" }));
    await screen.findByText("No reported written reviews are waiting for a decision.");
    expect(JSON.parse(String(patchCalls()[1][1].body)).expectedUpdatedAt).toBe("2026-01-04T10:00:00.000Z");
  });

  it("returns to the last available page after resolving its final report", async () => {
    window.sessionStorage.setItem(storageKey, token);
    let resolved = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        resolved = true;
        return Response.json({ success: true });
      }
      if (pathOf(input) === "/api/admin/reviews") {
        const page = Number(new URL(String(input), "http://localhost").searchParams.get("page"));
        const row = page === 2 ? { ...review, id: "page-two", content: "The last review on page two." } : review;
        return Response.json({
          ...queue(page, resolved ? 20 : 21, resolved ? 1 : 2),
          reviews: resolved && page === 2 ? [] : [row],
        });
      }
      return defaultFetch(input, init);
    });
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    fireEvent.click(screen.getByRole("button", { name: "Next reviews" }));
    await screen.findByText("The last review on page two.");
    fireEvent.click(screen.getByRole("button", { name: "Restore review" }));
    await screen.findByText(review.content);
    expect(screen.queryByText("The last review on page two.")).not.toBeInTheDocument();
    const queueReads = fetchMock.mock.calls.filter(([url]) => pathOf(url) === "/api/admin/reviews");
    expect(new URL(String(queueReads.at(-1)?.[0]), "http://localhost").searchParams.get("page")).toBe("1");
  });

  it("keeps the current filters when an earlier content-report action finishes", async () => {
    window.sessionStorage.setItem(storageKey, token);
    let finish: ((value: Response) => void) | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(input) === "/api/admin/reports") {
        if (init?.method === "PUT") return new Promise<Response>((resolve) => { finish = resolve; });
        const status = new URL(String(input), "http://localhost").searchParams.get("status");
        return Promise.resolve(Response.json({ ...reports(), reports: status === "all" ? [contentReport] : [] }));
      }
      return defaultFetch(input, init);
    });
    render(<AdminModerationPage />);
    await screen.findByText(contentReport.contentTitle);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "dismissed" } });
    await waitFor(() => expect(screen.queryByText(contentReport.contentTitle)).not.toBeInTheDocument());
    await act(async () => { finish!(Response.json({ success: true })); });
    await waitFor(() => {
      const reads = fetchMock.mock.calls.filter(([url, init]) => pathOf(url) === "/api/admin/reports" && !init?.method);
      expect(reads.length).toBeGreaterThanOrEqual(3);
      expect(new URL(String(reads.at(-1)?.[0]), "http://localhost").searchParams.get("status")).toBe("dismissed");
    });
    expect(screen.queryByText(contentReport.contentTitle)).not.toBeInTheDocument();
  });

  it("does not restore private queue data when an old authorized request finishes after token clearing", async () => {
    window.sessionStorage.setItem(storageKey, token);
    let finish: ((value: Response) => void) | undefined;
    let oldSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(input) === "/api/admin/reviews" && authorization(init) === token) {
        oldSignal = init?.signal;
        return new Promise<Response>((resolve) => { finish = resolve; });
      }
      return defaultFetch(input, init);
    });
    render(<AdminModerationPage />);
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token above to load the review queue.");
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => { finish!(Response.json(queue())); });
    expect(screen.queryByText(review.content)).not.toBeInTheDocument();
  });
});

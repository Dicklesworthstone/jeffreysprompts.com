import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextRequest } from "next/server";
import AdminModerationPage from "./page";
import { GET as getReports, PUT as reviewReport } from "@/app/api/admin/reports/route";
import { POST as reviewReports } from "@/app/api/admin/moderation/bulk-action/route";
import { createReportRepository } from "@/lib/reporting/report-repository";

const { toastError, toastSuccess, localeState } = vi.hoisted(() => ({
  toastError: vi.fn(), toastSuccess: vi.fn(), localeState: { value: "en" },
}));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ error: toastError, success: toastSuccess }),
}));
vi.mock("next-intl", () => ({ useLocale: () => localeState.value }));

const token = "test-moderation-token";
const storageKey = "jfp_admin_token_v1";
const review = {
  id: "review:prompt:idea-wizard:author",
  userId: "a48dc26d-bc55-408b-b6f9-bbd38a2e969b",
  contentType: "prompt", contentId: "idea-wizard", displayName: "Reviewer",
  rating: "up", content: "A useful review under moderation.",
  createdAt: "2026-01-01T10:00:00.000Z", updatedAt: "2026-01-02T10:00:00.000Z",
  helpfulCount: 3, notHelpfulCount: 1,
  report: { reason: "Please investigate this review.", createdAt: "2026-01-03T10:00:00.000Z" },
};
const contentReport = {
  id: "content-report-1", version: "report-version-1", contentType: "prompt", contentId: "idea-wizard",
  contentTitle: "Reported prompt", reason: "spam", reasonLabel: "Spam",
  details: "Please review this prompt.", status: "pending", createdAt: review.createdAt,
};
let reviews: typeof review[];
let genericReports: typeof contentReport[];
let permissions: { canRestore: boolean; canRemove: boolean; canViewUser: boolean };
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
  localeState.value = "en";
  window.sessionStorage.clear();
  reviews = [{ ...review, report: { ...review.report } }];
  genericReports = [];
  permissions = { canRestore: true, canRemove: true, canViewUser: true };
  toastError.mockClear();
  toastSuccess.mockClear();
  fetchMock = vi.fn(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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
    expect(screen.getByRole("link", { name: "Review restrictions for visitor " + review.userId }))
      .toHaveAttribute("href", "/admin/users/" + encodeURIComponent(review.userId) + "/moderate");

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

  it("links a known review author to localized visitor moderation with a safely encoded ID", async () => {
    localeState.value = "es";
    window.sessionStorage.setItem(storageKey, token);
    reviews[0].userId = "visitor/with?special-characters";
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    expect(screen.getByRole("link", { name: "Review restrictions for visitor " + reviews[0].userId }))
      .toHaveAttribute("href", "/es/admin/users/" + encodeURIComponent(reviews[0].userId) + "/moderate");
  });

  it("hides the visitor identity link when the server does not grant user-view access", async () => {
    window.sessionStorage.setItem(storageKey, token);
    permissions.canViewUser = false;
    render(<AdminModerationPage />);
    await screen.findByText(review.content);
    expect(screen.queryByRole("link", { name: /Review restrictions for visitor/ })).not.toBeInTheDocument();
    expect(screen.queryByText(review.userId)).not.toBeInTheDocument();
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
    permissions = { canRestore: false, canRemove: false, canViewUser: true };
    const view = render(<AdminModerationPage />);
    await screen.findByText(review.content);
    expect(screen.getByRole("button", { name: "Restore review" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove review" })).toBeDisabled();
    expect(patchCalls()).toHaveLength(0);
    view.unmount();

    permissions = { canRestore: true, canRemove: true, canViewUser: true };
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

// Exercise real routes, validation, version checks, and persistence. Only the
// HTTP transport is adapted here; the unrelated written-review queue keeps its fixture.
async function reportRouteFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "http://localhost");
  if (url.pathname === "/api/admin/reports") {
    const request = new NextRequest(url, { ...init, signal: init?.signal ?? undefined });
    return init?.method === "PUT" ? reviewReport(request) : getReports(request);
  }
  if (url.pathname === "/api/admin/moderation/bulk-action") {
    return reviewReports(new NextRequest(url, { ...init, signal: init?.signal ?? undefined }));
  }
  return defaultFetch(input, init);
}

async function seedReport(index = 1) {
  return createReportRepository().create({
    contentType: "prompt", contentId: index === 1 ? "idea-wizard" : `prompt-${index}`,
    contentTitle: `Content report ${index}`, reason: "spam",
    details: `Investigate the details of report ${index}.`, reporter: { id: `reporter-${index}` },
  });
}

describe("content report decisions through the real API", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("JFP_ADMIN_TOKEN", token);
    vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
    Reflect.deleteProperty(globalThis, "__jfp_content_report_store__");
    window.sessionStorage.setItem(storageKey, token);
    reviews = [];
    fetchMock.mockImplementation(reportRouteFetch);
  });

  it("records the displayed version and review notes, then shows the saved decision and content link", async () => {
    const report = await seedReport();
    render(<AdminModerationPage />);
    const card = await screen.findByRole("article", { name: "Report: Content report 1" });
    expect(within(card).getByRole("link", { name: "View Content" })).toHaveAttribute("href", "/prompts/idea-wizard");
    fireEvent.change(within(card).getByLabelText("Review notes for Content report 1"), {
      target: { value: "Verified the source. Follow up with the content owner." },
    });
    fireEvent.click(within(card).getByRole("button", { name: "Record removal decision" }));
    await screen.findByText("Verified the source. Follow up with the content owner.");
    expect(screen.getByText(/Removal decision recorded ·/)).toHaveTextContent("by super_admin");
    const saved = await createReportRepository().get(report.id);
    expect(saved).toMatchObject({ action: "remove", status: "actioned", reviewedBy: "super_admin" });
    expect(saved?.version).not.toBe(report.version);
    const [, init] = fetchMock.mock.calls.find(([, value]) => value?.method === "PUT")!;
    expect(JSON.parse(String(init.body))).toMatchObject({ reportId: report.id, expectedVersion: report.version });
    expect(toastSuccess).toHaveBeenCalledWith("Decision recorded", "Removal decision recorded");
    expect(within(card).queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
  });

  it("refreshes a stale report without overwriting another reviewer's decision", async () => {
    const report = await seedReport();
    render(<AdminModerationPage />);
    await screen.findByText("Content report 1");
    await createReportRepository().review({ reportId: report.id, expectedVersion: report.version,
      action: "warn", reviewerId: "moderator", notes: "Another reviewer has already investigated." });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await screen.findByText("Another reviewer has already investigated.");
    expect(screen.getByRole("alert")).toHaveTextContent("This report changed.");
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(await createReportRepository().get(report.id)).toMatchObject({ action: "warn", reviewedBy: "moderator" });
  });

  it("reaches the second page, resets filters to page one, and backs up after resolving the last pending row", async () => {
    for (let index = 1; index <= 21; index++) await seedReport(index);
    const lastPage = await createReportRepository().query({ status: "pending", sort: "priority", page: 2, limit: 20 });
    render(<AdminModerationPage />);
    await screen.findByText("Page 1 of 2 · 21 reports");
    fireEvent.click(screen.getByRole("button", { name: "Next content reports" }));
    await screen.findByText("Page 2 of 2 · 21 reports");
    expect(screen.getAllByRole("article")).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Filter reports by status"), { target: { value: "pending" } });
    await screen.findByText("Page 1 of 2 · 21 reports");
    fireEvent.click(screen.getByRole("button", { name: "Next content reports" }));
    await screen.findByText(lastPage.reports[0].contentTitle!);
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(20));
    expect(screen.queryByRole("navigation", { name: "Content report pages" })).not.toBeInTheDocument();
    expect(screen.queryByText(lastPage.reports[0].contentTitle!)).not.toBeInTheDocument();
    const reads = fetchMock.mock.calls.filter(([url, init]) => pathOf(url) === "/api/admin/reports" && !init?.method);
    expect(new URL(String(reads.at(-1)![0]), "http://localhost").searchParams.get("page")).toBe("1");
    expect((await createReportRepository().get(lastPage.reports[0].id))?.status).toBe("dismissed");
  });

  it("reports partial bulk success with the affected title and preserves an intervening decision", async () => {
    const first = await seedReport();
    const second = await seedReport(2);
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(input) === "/api/admin/moderation/bulk-action") {
        await createReportRepository().review({ reportId: first.id, expectedVersion: first.version,
          action: "dismiss", reviewerId: "moderator", notes: "Already checked by another reviewer." });
      }
      return reportRouteFetch(input, init);
    });
    render(<AdminModerationPage />);
    await screen.findByText("Content report 1");
    fireEvent.click(screen.getByRole("button", { name: "Select pending reports on this page" }));
    fireEvent.change(screen.getByLabelText("Bulk review notes (optional)"), { target: { value: "Escalate these reports for follow-up." } });
    fireEvent.click(screen.getByRole("button", { name: "Record warning decisions" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm warn" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("1 of 2 decisions recorded.");
    expect(alert).toHaveTextContent("Content report 1: This report changed.");
    await screen.findByText("Escalate these reports for follow-up.");
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(await createReportRepository().get(first.id)).toMatchObject({ action: "dismiss", reviewNotes: "Already checked by another reviewer." });
    expect(await createReportRepository().get(second.id)).toMatchObject({ action: "warn", reviewNotes: "Escalate these reports for follow-up." });
    const [, init] = fetchMock.mock.calls.find(([url]) => pathOf(url) === "/api/admin/moderation/bulk-action")!;
    expect(JSON.parse(String(init.body)).items).toEqual(expect.arrayContaining([
      { reportId: first.id, expectedVersion: first.version }, { reportId: second.id, expectedVersion: second.version },
    ]));
  });

  it("shows a storage failure instead of an empty queue and loads the saved report after retry", async () => {
    await seedReport();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example.invalid");
    render(<AdminModerationPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Report storage is temporarily unavailable.");
    expect(screen.queryByText("No matching reports")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Content reports" })).queryByText("0 pending")).not.toBeInTheDocument();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Content report 1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves draft notes after an unconfirmed decision and saves them on a deliberate retry", async () => {
    const report = await seedReport();
    render(<AdminModerationPage />);
    const notes = await screen.findByLabelText("Review notes for Content report 1");
    fireEvent.change(notes, { target: { value: "Keep this investigation note." } });
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example.invalid");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The decision has not been confirmed.");
    expect(notes).toHaveValue("Keep this investigation note.");
    expect(toastSuccess).not.toHaveBeenCalled();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    expect((await createReportRepository().get(report.id))?.status).toBe("pending");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).not.toBeDisabled());
    expect(screen.getByLabelText("Review notes for Content report 1")).toHaveValue("Keep this investigation note.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await screen.findByText("Keep this investigation note.");
    expect(await createReportRepository().get(report.id)).toMatchObject({ status: "dismissed", reviewNotes: "Keep this investigation note." });
  });
});

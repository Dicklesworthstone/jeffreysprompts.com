import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AdminDmcaPage from "./page";

const { toastError, toastSuccess } = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ error: toastError, success: toastSuccess }) }));

const token = "dmca-review-test-token";
const storageKey = "jfp_admin_token_v1";
const initial = {
  id: "notice-1", claimantName: "Private Claimant", claimantEmail: "claimant@example.test",
  claimantAddress: "Private postal address", copyrightedWorkDescription: "Original prompt collection",
  copyrightedWorkUrl: "https://example.test/original", infringingContentUrl: "https://example.test/copy",
  signature: "Claimant Signature", signatureDate: "2026-12-01T10:00:00.000Z",
  status: "pending", createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  reviewNotes: "Prior review note", resolvedAt: null as string | null, resolvedBy: null as string | null,
};
let notice: typeof initial;
let canModerate: boolean;
let total: number;
let sequence: number;
let fetchMock: ReturnType<typeof vi.fn>;
const auth = (init?: RequestInit) => new Headers(init?.headers).get("x-jfp-admin-token");
const urlOf = (value: RequestInfo | URL) => new URL(String(value), "http://localhost");
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");
const reads = () => fetchMock.mock.calls.filter(([, init]) => init?.method !== "PUT");
function listPayload(page = 1) {
  return {
    requests: [notice], stats: { pending: notice.status === "pending" ? total : 0, removed: notice.status === "removed" ? total : 0 },
    pagination: { page, limit: 20, total, totalPages: Math.ceil(total / 20) }, canModerate,
  };
}
async function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (auth(init) !== token) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (init?.method === "PUT") {
    const update = JSON.parse(String(init.body));
    if (update.expectedUpdatedAt !== notice.updatedAt) {
      return Response.json({ error: "Notice changed. Reload before deciding." }, { status: 409 });
    }
    sequence += 1;
    const now = `2026-12-01T11:00:00.${String(sequence).padStart(3, "0")}Z`;
    notice = { ...notice, status: update.status, reviewNotes: update.reviewNotes,
      updatedAt: now, resolvedAt: now, resolvedBy: "moderator" };
    return Response.json({ success: true, request: notice });
  }
  return Response.json(listPayload(Number(urlOf(input).searchParams.get("page") ?? 1)));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function openQueue() {
  window.sessionStorage.setItem(storageKey, token);
  render(<AdminDmcaPage />);
  await screen.findByText("Private Claimant");
}
beforeEach(() => {
  window.sessionStorage.clear();
  notice = structuredClone(initial);
  canModerate = true;
  total = 1;
  sequence = 0;
  toastError.mockClear(); toastSuccess.mockClear();
  fetchMock = vi.fn(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.sessionStorage.clear(); });

describe("DMCA review queue", () => {
  it("applies a tab token explicitly and displays the full private notice", async () => {
    render(<AdminDmcaPage />);
    await screen.findByText("Enter a valid administrator token above to load DMCA requests.");
    const before = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: `  ${token}  ` } });
    expect(fetchMock).toHaveBeenCalledTimes(before);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    await screen.findByText("Private Claimant");
    expect(screen.getByText("Private postal address")).toBeInTheDocument();
    expect(screen.getByText(/Claimant Signature/)).toBeInTheDocument();
    expect(window.sessionStorage.getItem(storageKey)).toBe(token);
    for (const [url, init] of fetchMock.mock.calls.slice(before)) {
      expect(auth(init)).toBe(token);
      expect(String(url)).not.toContain(token);
      expect(init.cache).toBe("no-store");
    }
  });

  it("records the decision and review notes against the displayed version", async () => {
    await openQueue();
    fireEvent.change(screen.getByLabelText("Review notes"), { target: { value: "  Reviewed the supplied materials.  " } });
    fireEvent.click(screen.getByRole("button", { name: "Record removal" }));
    await screen.findByRole("button", { name: "Record restoration" });
    expect(writes()).toHaveLength(1);
    const [, init] = writes()[0];
    expect(auth(init)).toBe(token);
    expect(init.cache).toBe("no-store");
    expect(JSON.parse(init.body)).toEqual({
      requestId: initial.id, status: "removed", expectedUpdatedAt: initial.updatedAt,
      reviewNotes: "Reviewed the supplied materials.",
    });
    expect(toastSuccess).toHaveBeenCalledWith("DMCA decision recorded.");
    expect(screen.getByLabelText("Review notes")).toHaveValue("Reviewed the supplied materials.");
  });

  it("preserves notes on conflict and requires reloading the new version", async () => {
    await openQueue();
    fireEvent.change(screen.getByLabelText("Review notes"), { target: { value: "Keep this draft" } });
    notice = { ...notice, status: "counter_pending", updatedAt: "2026-12-01T10:30:00.000Z" };
    fireEvent.click(screen.getByRole("button", { name: "Record removal" }));
    await screen.findByRole("button", { name: "Reload queue" });
    expect(screen.getByLabelText("Review notes")).toHaveValue("Keep this draft");
    expect(screen.getByRole("button", { name: "Record removal" })).toBeDisabled();
    expect(toastSuccess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload queue" }));
    await screen.findByRole("button", { name: "Record restoration" });
    expect(screen.getByLabelText("Review notes")).toHaveValue("Keep this draft");
    fireEvent.click(screen.getByRole("button", { name: "Record restoration" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(JSON.parse(writes()[1][1].body).expectedUpdatedAt).toBe("2026-12-01T10:30:00.000Z");
  });

  it("does not offer mutation controls to read-only staff", async () => {
    canModerate = false;
    await openQueue();
    expect(screen.queryByRole("button", { name: "Record removal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Review notes")).not.toBeInTheDocument();
    expect(screen.getByText(/Prior review note/)).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
  });

  it("uses server pagination and resets page when the filter changes", async () => {
    total = 121;
    await openQueue();
    expect(screen.getByText("Page 1 of 7 · 121 notices")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(urlOf(reads().at(-1)![0]).searchParams.get("page")).toBe("2"));
    await screen.findByText("Private Claimant");
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "counter_pending" } });
    await waitFor(() => expect(urlOf(reads().at(-1)![0]).searchParams.get("status")).toBe("counter_pending"));
    expect(urlOf(reads().at(-1)![0]).searchParams.get("page")).toBe("1");
    fireEvent.change(screen.getByLabelText("Search notices"), { target: { value: "original work" } });
    await waitFor(() => expect(urlOf(reads().at(-1)![0]).searchParams.get("search")).toBe("original work"));
  });

  it("ignores an older queue response after filters change", async () => {
    window.sessionStorage.setItem(storageKey, token);
    const pending = deferred<Response>();
    fetchMock.mockImplementationOnce(() => pending.promise);
    render(<AdminDmcaPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Search notices"), { target: { value: "new query" } });
    await screen.findByText("Private Claimant");
    await act(async () => pending.resolve(Response.json({ ...listPayload(), requests: [{ ...notice, claimantName: "Obsolete result" }] })));
    expect(screen.queryByText("Obsolete result")).not.toBeInTheDocument();
    expect(screen.getByText("Private Claimant")).toBeInTheDocument();
  });

  it("clears private notices and ignores an in-flight decision after the token is cleared", async () => {
    await openQueue();
    const pending = deferred<Response>();
    fetchMock.mockImplementationOnce(() => pending.promise);
    fireEvent.click(screen.getByRole("button", { name: "Record removal" }));
    fireEvent.click(screen.getByRole("button", { name: "Record removal" }));
    expect(writes()).toHaveLength(1);
    const signal = writes()[0][1].signal;
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token above to load DMCA requests.");
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve(Response.json({ success: true, request: { ...notice, status: "removed" } })));
    expect(screen.queryByText("Private Claimant")).not.toBeInTheDocument();
    expect(screen.queryByText("Private postal address")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("shows backend failures as errors and recovers through Retry", async () => {
    window.sessionStorage.setItem(storageKey, token);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Notice storage is temporarily unavailable." }, { status: 503 }));
    render(<AdminDmcaPage />);
    await screen.findByRole("alert");
    expect(screen.queryByText("No DMCA requests")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Private Claimant");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

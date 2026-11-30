import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import AdminTicketsPage from "./page";

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(), toastSuccess: vi.fn(),
}));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ error: toastError, success: toastSuccess }),
}));

const token = "test-support-token";
const storageKey = "jfp_admin_token_v1";
const initialTicket = {
  id: "ticket-id-1", ticketNumber: "SUP-20261130-1234",
  name: "Alice", email: "alice@example.test", subject: "Cannot export my workflow",
  message: "My workflow export fails.\nPlease help.",
  category: "technical", priority: "high", status: "open",
  createdAt: "2026-11-30T10:00:00.000Z", updatedAt: "2026-11-30T10:00:00.000Z",
  messages: [
    { id: "message-1", author: "user", body: "My workflow export fails.\nPlease help.", createdAt: "2026-11-30T10:00:00.000Z" },
    { id: "message-2", author: "support", body: "Which browser are you using?", createdAt: "2026-11-30T10:10:00.000Z" },
  ],
  notes: [{ id: "note-1", author: "support", body: "Investigate the export service.", createdAt: "2026-11-30T10:15:00.000Z" }],
};
let ticket: typeof initialTicket;
let canManage: boolean;
let total: number;
let sequence: number;
let fetchMock: ReturnType<typeof vi.fn>;

function auth(init?: RequestInit) {
  return new Headers(init?.headers).get("x-jfp-admin-token");
}
function urlOf(input: RequestInfo | URL) {
  return new URL(String(input), "http://localhost");
}
function summary(value = ticket) {
  return {
    id: value.id, ticketNumber: value.ticketNumber, name: value.name, email: value.email,
    subject: value.subject, category: value.category, priority: value.priority,
    status: value.status, createdAt: value.createdAt, updatedAt: value.updatedAt,
  };
}
function listPayload(page = 1) {
  return {
    tickets: [summary()],
    stats: { open: ticket.status === "open" ? total : 0, pending: 0, resolved: ticket.status === "resolved" ? total : 0, closed: 0 },
    pagination: { page, limit: 20, total, totalPages: Math.ceil(total / 20) },
    canManage,
  };
}
function writeCalls() {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");
}
function listCalls() {
  return fetchMock.mock.calls.filter(([url, init]) =>
    !init?.method && !urlOf(url).searchParams.has("ticketNumber"));
}
async function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (auth(init) !== token) return Response.json({ error: "unauthorized" }, { status: 401 });
  const url = urlOf(input);
  if (url.pathname !== "/api/admin/tickets") throw new Error("Unexpected support request");
  if (init?.method === "PUT") {
    const update = JSON.parse(String(init.body));
    if (update.expectedUpdatedAt !== ticket.updatedAt) {
      return Response.json({ code: "conflict", error: "Ticket changed. Reload before saving." }, { status: 409 });
    }
    sequence += 1;
    const now = "2026-11-30T11:00:00." + String(sequence).padStart(3, "0") + "Z";
    ticket = { ...ticket, updatedAt: now, status: update.status ?? (update.reply ? "pending" : ticket.status) };
    if (update.reply) ticket.messages = [...ticket.messages, { id: "reply-" + sequence, author: "support", body: update.reply, createdAt: now }];
    if (update.note) ticket.notes = [...ticket.notes, { id: "note-" + sequence, author: "support", body: update.note, createdAt: now }];
    return Response.json({ success: true, ticket, canManage });
  }
  if (url.searchParams.has("ticketNumber")) return Response.json({ ticket, canManage });
  return Response.json(listPayload(Number(url.searchParams.get("page") ?? 1)));
}
async function openConversation() {
  fireEvent.click(await screen.findByRole("button", { name: /Open ticket SUP-/ }));
  await screen.findByText("Which browser are you using?");
}
function setReply(value: string) {
  fireEvent.change(screen.getByLabelText("Reply to customer"), { target: { value } });
}

beforeEach(() => {
  window.sessionStorage.clear();
  ticket = structuredClone(initialTicket);
  canManage = true;
  total = 1;
  sequence = 0;
  toastError.mockClear();
  toastSuccess.mockClear();
  fetchMock = vi.fn(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe("support operator inbox", () => {
  it("applies a session token explicitly and loads the complete conversation and internal notes", async () => {
    render(<AdminTicketsPage />);
    await screen.findByText("Enter a valid administrator token above to load support tickets.");
    const beforeTyping = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: "  " + token + "  " } });
    expect(fetchMock).toHaveBeenCalledTimes(beforeTyping);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    await screen.findByRole("button", { name: /Open ticket SUP-/ });
    expect(window.sessionStorage.getItem(storageKey)).toBe(token);
    expect(screen.queryByText("Investigate the export service.")).not.toBeInTheDocument();

    await openConversation();
    expect(screen.getByText("My workflow export fails. Please help.")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Internal notes" }))
      .getByText("Investigate the export service.")).toBeInTheDocument();
    for (const [url, init] of fetchMock.mock.calls.slice(beforeTyping)) {
      expect(auth(init)).toBe(token);
      expect(String(url)).not.toContain(token);
      expect(init.cache).toBe("no-store");
    }
  });

  it("saves a reply, internal note and final status together against the displayed version", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminTicketsPage />);
    await openConversation();
    setReply("  Export now works.\nPlease try again.  ");
    fireEvent.change(screen.getByLabelText("Add internal note"), { target: { value: "  Confirmed the fix.  " } });
    fireEvent.change(screen.getByLabelText("Status after update"), { target: { value: "resolved" } });
    fireEvent.click(screen.getByRole("button", { name: "Save ticket update" }));

    await screen.findByText("Confirmed the fix.");
    expect(writeCalls()).toHaveLength(1);
    expect(JSON.parse(String(writeCalls()[0][1].body))).toEqual({
      ticketNumber: ticket.ticketNumber, expectedUpdatedAt: initialTicket.updatedAt,
      reply: "Export now works.\nPlease try again.", note: "Confirmed the fix.", status: "resolved",
    });
    expect(auth(writeCalls()[0][1])).toBe(token);
    expect(screen.getByLabelText("Reply to customer")).toHaveValue("");
    expect(screen.getByLabelText("Add internal note")).toHaveValue("");
    expect(screen.getByLabelText("Status after update")).toHaveValue("");
    expect(ticket.status).toBe("resolved");
    expect(toastSuccess).toHaveBeenCalledWith("Ticket updated.");
  });

  it("uses pagination and resets to the first page when filters change", async () => {
    window.sessionStorage.setItem(storageKey, token);
    total = 21;
    render(<AdminTicketsPage />);
    await screen.findByText("Page 1 of 2");
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await screen.findByText("Page 2 of 2");
    expect(urlOf(listCalls().at(-1)![0]).searchParams.get("page")).toBe("2");

    fireEvent.change(screen.getByLabelText("Category"), { target: { value: "technical" } });
    await waitFor(() => expect(urlOf(listCalls().at(-1)![0]).searchParams.get("category")).toBe("technical"));
    expect(urlOf(listCalls().at(-1)![0]).searchParams.get("page")).toBe("1");
    await screen.findByText("Page 1 of 2");
    fireEvent.change(screen.getByLabelText("Search tickets"), { target: { value: "alice@example.test" } });
    await waitFor(() => expect(urlOf(listCalls().at(-1)![0]).searchParams.get("search")).toBe("alice@example.test"));
  });

  it("preserves edits after a concurrent change and requires an explicit reload before retrying", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminTicketsPage />);
    await openConversation();
    setReply("My pending response");
    fireEvent.change(screen.getByLabelText("Add internal note"), { target: { value: "Keep this note" } });
    ticket.updatedAt = "2026-11-30T10:30:00.000Z";
    ticket.messages.push({ id: "concurrent-reply", author: "user", body: "I am using Firefox.", createdAt: ticket.updatedAt });
    fireEvent.click(screen.getByRole("button", { name: "Save ticket update" }));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Reply to customer")).toHaveValue("My pending response");
    expect(screen.getByRole("button", { name: "Save ticket update" })).toBeDisabled();
    expect(writeCalls()).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    await screen.findByText("I am using Firefox.");
    expect(screen.getByLabelText("Add internal note")).toHaveValue("Keep this note");
    fireEvent.click(screen.getByRole("button", { name: "Save ticket update" }));
    await screen.findByText("My pending response");
    expect(JSON.parse(String(writeCalls()[1][1].body)).expectedUpdatedAt).toBe("2026-11-30T10:30:00.000Z");
    expect(writeCalls()).toHaveLength(2);
  });

  it("does not retry an ambiguous failed write automatically or discard the draft", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminTicketsPage />);
    await openConversation();
    setReply("A response that may have arrived");
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === "PUT") {
        await defaultFetch(input, init);
        throw new Error("Connection interrupted after publication");
      }
      return defaultFetch(input, init);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save ticket update" }));
    await screen.findByRole("alert");
    expect(writeCalls()).toHaveLength(1);
    expect(screen.getByLabelText("Reply to customer")).toHaveValue("A response that may have arrived");
    expect(screen.getByRole("button", { name: "Save ticket update" })).toBeDisabled();
    expect(toastError).toHaveBeenCalledWith("The update could not be confirmed. Reload the conversation before sending again.");
    fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    await within(screen.getByRole("region", { name: "Conversation" })).findByText("A response that may have arrived");
    expect(writeCalls()).toHaveLength(1);
  });

  it("keeps read-only roles from submitting replies, notes or status changes", async () => {
    window.sessionStorage.setItem(storageKey, token);
    canManage = false;
    render(<AdminTicketsPage />);
    await openConversation();
    expect(screen.getByText("Your role has read-only access to this ticket.")).toBeInTheDocument();
    expect(screen.getByLabelText("Reply to customer")).toBeDisabled();
    expect(screen.getByLabelText("Add internal note")).toBeDisabled();
    expect(screen.getByLabelText("Status after update")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save ticket update" })).toBeDisabled();
    expect(writeCalls()).toHaveLength(0);
  });

  it("clears private ticket data when access is cleared and ignores late responses", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminTicketsPage />);
    await openConversation();
    let release!: (response: Response) => void;
    fetchMock.mockImplementation((input, init) => {
      if (auth(init) === token && urlOf(input).searchParams.has("ticketNumber")) {
        return new Promise<Response>(resolve => { release = resolve; });
      }
      return defaultFetch(input, init);
    });
    fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    await screen.findByText("Loading conversation...");
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token above to load support tickets.");
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(screen.queryByText("Investigate the export service.")).not.toBeInTheDocument();
    await act(async () => { release(Response.json({ ticket, canManage: true })); });
    expect(screen.queryByText("Which browser are you using?")).not.toBeInTheDocument();
    expect(screen.queryByText("Investigate the export service.")).not.toBeInTheDocument();
  });

  it("keeps the current filters when refreshing the list after a ticket update", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminTicketsPage />);
    await openConversation();
    setReply("Thanks for the details");
    let finishWrite!: () => void;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === "PUT") await new Promise<void>(resolve => { finishWrite = resolve; });
      return defaultFetch(input, init);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save ticket update" }));
    await screen.findByRole("button", { name: "Saving..." });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "urgent" } });
    await waitFor(() => expect(urlOf(listCalls().at(-1)![0]).searchParams.get("priority")).toBe("urgent"));
    await act(async () => { finishWrite(); });
    await screen.findByText("Thanks for the details");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(urlOf(listCalls().at(-1)![0]).searchParams.get("priority")).toBe("urgent");
  });

  it("ignores older list responses when a newer search finishes first", async () => {
    window.sessionStorage.setItem(storageKey, token);
    let releaseOld!: (response: Response) => void;
    fetchMock.mockImplementation(async (input, init) => {
      if (urlOf(input).searchParams.get("search") === "old") {
        return new Promise<Response>(resolve => { releaseOld = resolve; });
      }
      if (urlOf(input).searchParams.get("search") === "new") {
        return Response.json({ ...listPayload(), tickets: [{ ...summary(), subject: "Newest matching ticket" }] });
      }
      return defaultFetch(input, init);
    });
    render(<AdminTicketsPage />);
    await screen.findByRole("button", { name: /Open ticket SUP-/ });
    fireEvent.change(screen.getByLabelText("Search tickets"), { target: { value: "old" } });
    await waitFor(() => expect(releaseOld).toBeDefined());
    fireEvent.change(screen.getByLabelText("Search tickets"), { target: { value: "new" } });
    await screen.findByText("Newest matching ticket");
    await act(async () => {
      releaseOld(Response.json({ ...listPayload(), tickets: [{ ...summary(), subject: "Stale matching ticket" }] }));
    });
    expect(screen.getByText("Newest matching ticket")).toBeInTheDocument();
    expect(screen.queryByText("Stale matching ticket")).not.toBeInTheDocument();
  });
});

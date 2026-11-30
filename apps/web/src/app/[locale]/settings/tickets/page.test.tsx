import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SupportTicketsPage from "./page";

const mockSuccess = vi.fn();
const mockError = vi.fn();
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: mockSuccess, error: mockError }),
}));

const STORAGE_KEY = "jfpSupportTickets";

function makeTicket(ticketNumber = "SUP-20260112-A1B2C3D4E5F6") {
  return {
    ticketNumber,
    accessToken: "saved-capability-" + ticketNumber,
    name: "Jane",
    email: "jane@example.com",
    subject: "Issue " + ticketNumber,
    category: "technical",
    priority: "normal",
    status: "open",
    createdAt: "2026-01-12T10:00:00.000Z",
    updatedAt: "2026-01-12T10:00:00.000Z",
    messages: [{
      id: "initial-" + ticketNumber,
      author: "user",
      body: "Initial question " + ticketNumber,
      createdAt: "2026-01-12T10:00:00.000Z",
    }],
  };
}

type Ticket = ReturnType<typeof makeTicket>;

function publicTicket(ticket: Ticket) {
  return {
    ticketNumber: ticket.ticketNumber,
    subject: ticket.subject,
    category: ticket.category,
    priority: ticket.priority,
    status: ticket.status,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    messages: ticket.messages,
  };
}

function jsonResponse(payload: unknown, ok = true, status = ok ? 200 : 400) {
  return { ok, status, json: async () => payload };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function savedTickets(): Ticket[] {
  return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as Ticket[];
}

function lookUp(ticketNumber: string, accessToken: string) {
  fireEvent.change(screen.getByLabelText("Ticket number"), { target: { value: ticketNumber } });
  fireEvent.change(screen.getByLabelText("Ticket access token"), { target: { value: accessToken } });
  fireEvent.click(screen.getByRole("button", { name: "Find ticket" }));
}

// happy-dom binds Storage methods to each instance; intercept the window getter
// so restoring the mock never mutates or leaks through that Storage proxy.
function interceptStorageWrites(implementation?: (key: string, value: string) => void) {
  const storage = window.localStorage;
  const setItem = vi.fn(implementation ?? ((key: string, value: string) => storage.setItem(key, value)));
  vi.spyOn(window, "localStorage", "get").mockReturnValue(new Proxy(storage, {
    get(target, property) {
      return property === "setItem" ? setItem : Reflect.get(target, property);
    },
  }));
  return setItem;
}

describe("My Tickets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn());
    localStorage.removeItem(STORAGE_KEY);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("imports a verified lookup with its capability, opens the conversation, and restores it on reload", async () => {
    const ticket = makeTicket();
    vi.mocked(fetch).mockResolvedValue(jsonResponse({
      ticket: { ...publicTicket(ticket), accessToken: "do-not-trust-an-echoed-token" },
    }) as Response);
    const view = render(<SupportTicketsPage />);

    lookUp(ticket.ticketNumber.toLowerCase(), "  provided-capability  ");

    expect(await screen.findByText(ticket.messages[0].body)).toBeInTheDocument();
    expect(screen.getByLabelText("Add a reply")).toBeInTheDocument();
    await waitFor(() => {
      expect(savedTickets()).toEqual([expect.objectContaining({
        ticketNumber: ticket.ticketNumber,
        accessToken: "provided-capability",
        messages: ticket.messages,
      })]);
    });
    const request = new URL(String(vi.mocked(fetch).mock.calls[0][0]), "https://example.com");
    expect(request.searchParams.get("ticketToken")).toBe("provided-capability");
    expect(vi.mocked(fetch).mock.calls[0][1]).toEqual({ cache: "no-store" });

    view.unmount();
    render(<SupportTicketsPage />);
    expect(await screen.findByText(ticket.subject)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View details" }));
    expect(screen.getByText(ticket.messages[0].body)).toBeInTheDocument();
    expect(screen.getByLabelText("Add a reply")).toBeInTheDocument();
  });

  it("uses the complete authoritative reply response, including concurrent support replies", async () => {
    const ticket = makeTicket();
    localStorage.setItem(STORAGE_KEY, JSON.stringify([ticket]));
    const messages = [
      ...ticket.messages,
      { id: "agent-1", author: "support", body: "I found the problem.", createdAt: "2026-01-12T10:01:00.000Z" },
      { id: "reply-1", author: "user", body: "Thanks!\n  Here is a detail.", createdAt: "2026-01-12T10:02:00.000Z" },
    ];
    vi.mocked(fetch).mockResolvedValue(jsonResponse({
      success: true,
      ticket: { ticketNumber: ticket.ticketNumber, status: "pending", updatedAt: "2026-01-12T10:02:00.000Z", messages },
    }) as Response);
    render(<SupportTicketsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: messages[2].body } });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));

    expect(await screen.findByText("I found the problem.")).toBeInTheDocument();
    await waitFor(() => expect(savedTickets()[0].messages).toEqual(messages));
    expect(screen.getByLabelText("Add a reply")).toHaveValue("");
    expect(savedTickets()[0]).toMatchObject({ accessToken: ticket.accessToken, subject: ticket.subject, status: "pending" });
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({
      ticketNumber: ticket.ticketNumber,
      ticketToken: ticket.accessToken,
      message: messages[2].body,
    });
    expect(mockSuccess).toHaveBeenCalledWith("Reply sent.");
  });

  it("keeps per-ticket drafts when switching conversations", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([makeTicket("SUP-A"), makeTicket("SUP-B")]));
    render(<SupportTicketsPage />);
    await screen.findByText("Issue SUP-B");
    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[0]);
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "Draft for A" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[1]);
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "Draft for B" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[0]);
    expect(screen.getByLabelText("Add a reply")).toHaveValue("Draft for A");
    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[1]);
    expect(screen.getByLabelText("Add a reply")).toHaveValue("Draft for B");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("prevents duplicate replies and keeps text edited while a reply is sending", async () => {
    const ticket = makeTicket();
    const pending = deferred<ReturnType<typeof jsonResponse>>();
    localStorage.setItem(STORAGE_KEY, JSON.stringify([ticket]));
    vi.mocked(fetch).mockReturnValue(pending.promise as Promise<Response>);
    render(<SupportTicketsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "First reply" } });
    const send = screen.getByRole("button", { name: "Send reply" });
    act(() => {
      fireEvent.click(send);
      fireEvent.click(send);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "My next reply" } });
    const messages = [...ticket.messages, {
      id: "reply-1", author: "user", body: "First reply", createdAt: "2026-01-12T10:01:00.000Z",
    }];
    await act(async () => {
      pending.resolve(jsonResponse({
        ticket: { ticketNumber: ticket.ticketNumber, status: "open", updatedAt: "2026-01-12T10:01:00.000Z", messages },
      }));
    });
    expect(screen.getByLabelText("Add a reply")).toHaveValue("My next reply");
    expect(screen.getByRole("button", { name: "Send reply" })).toBeEnabled();
    expect(savedTickets()[0].messages).toEqual(messages);
  });

  it("keeps a failed reply draft and does not invent a successful local message", async () => {
    const ticket = makeTicket();
    localStorage.setItem(STORAGE_KEY, JSON.stringify([ticket]));
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ error: "Support is temporarily unavailable." }, false) as Response);
    render(<SupportTicketsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "Please keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));

    await waitFor(() => expect(mockError).toHaveBeenCalledWith("Support is temporarily unavailable."));
    expect(screen.getByLabelText("Add a reply")).toHaveValue("Please keep this draft");
    expect(savedTickets()[0].messages).toEqual(ticket.messages);
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it("merges a late refresh without erasing a newer reply or a newly looked-up ticket", async () => {
    const first = makeTicket("SUP-A");
    const second = makeTicket("SUP-B");
    const refreshing = deferred<ReturnType<typeof jsonResponse>>();
    const messages = [...first.messages, {
      id: "new-reply", author: "user", body: "A newer reply", createdAt: "2026-01-12T10:02:00.000Z",
    }];
    localStorage.setItem(STORAGE_KEY, JSON.stringify([first]));
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (init?.method === "PUT") {
        return Promise.resolve(jsonResponse({
          ticket: { ticketNumber: first.ticketNumber, status: "open", updatedAt: "2026-01-12T10:02:00.000Z", messages },
        }) as Response);
      }
      const number = new URL(String(input), "https://example.com").searchParams.get("ticketNumber");
      return number === first.ticketNumber
        ? refreshing.promise as Promise<Response>
        : Promise.resolve(jsonResponse({ ticket: publicTicket(second) }) as Response);
    });
    render(<SupportTicketsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "A newer reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
    expect(await screen.findByText("A newer reply")).toBeInTheDocument();
    lookUp(second.ticketNumber, "new-capability");
    expect(await screen.findByText(second.messages[0].body)).toBeInTheDocument();

    await act(async () => {
      refreshing.resolve(jsonResponse({
        ticket: { ...publicTicket(first), status: "pending", updatedAt: "2026-01-12T10:01:00.000Z" },
      }));
    });
    await waitFor(() => expect(savedTickets()).toHaveLength(2));
    expect(savedTickets().find((ticket) => ticket.ticketNumber === first.ticketNumber)).toMatchObject({
      status: "open", updatedAt: "2026-01-12T10:02:00.000Z", messages,
    });
    expect(savedTickets().find((ticket) => ticket.ticketNumber === second.ticketNumber)?.accessToken).toBe("new-capability");
    expect(screen.getByText(second.subject)).toBeInTheDocument();
  });

  it("retains failed refreshes while saving successful ones and reports the partial failure", async () => {
    const first = makeTicket("SUP-A");
    const second = makeTicket("SUP-B");
    localStorage.setItem(STORAGE_KEY, JSON.stringify([first, second]));
    vi.mocked(fetch).mockImplementation((input) => {
      const number = new URL(String(input), "https://example.com").searchParams.get("ticketNumber");
      return Promise.resolve(number === first.ticketNumber
        ? jsonResponse({ ticket: { ...publicTicket(first), status: "resolved", updatedAt: "2026-01-12T10:01:00.000Z" } }) as Response
        : jsonResponse({ error: "Unavailable" }, false) as Response);
    });
    render(<SupportTicketsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Refresh status" }));

    await waitFor(() => expect(mockError).toHaveBeenCalledWith(
      "Some tickets could not be refreshed. Their saved conversations are still available."
    ));
    expect(savedTickets().find((ticket) => ticket.ticketNumber === first.ticketNumber)?.status).toBe("resolved");
    expect(savedTickets().find((ticket) => ticket.ticketNumber === second.ticketNumber)).toEqual(second);
    expect(mockSuccess).not.toHaveBeenCalledWith("Tickets refreshed.");
  });

  it("rejects mismatched or malformed lookup responses without persisting unverified capabilities", async () => {
    const ticket = makeTicket("SUP-WRONG");
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ticket: publicTicket(ticket) }) as Response);
    render(<SupportTicketsPage />);
    lookUp("SUP-REQUESTED", "unverified-capability");

    await waitFor(() => expect(mockError).toHaveBeenCalledWith("Unable to read this ticket. Please try again."));
    expect(screen.queryByText(ticket.subject)).not.toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("keeps a loaded conversation and its capability visible if browser storage fails", async () => {
    const ticket = makeTicket();
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ticket: publicTicket(ticket) }) as Response);
    interceptStorageWrites(() => { throw new Error("Storage is full"); });
    render(<SupportTicketsPage />);
    lookUp(ticket.ticketNumber, "keep-this-capability");

    expect(await screen.findByText(ticket.messages[0].body)).toBeInTheDocument();
    expect(screen.getByText("Token: keep-this-capability")).toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent("this browser could not save it");
    expect(screen.getByLabelText("Add a reply")).toBeInTheDocument();
    expect(mockSuccess).toHaveBeenCalledWith("Ticket loaded.");
  });

  it("ignores malformed saved data without crashing or overwriting it on mount", () => {
    const malformed = JSON.stringify([null, { ticketNumber: 1 }, { ticketNumber: "SUP-BAD", messages: "bad" }]);
    localStorage.setItem(STORAGE_KEY, malformed);
    render(<SupportTicketsPage />);
    expect(screen.getByText(/No tickets yet/)).toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(malformed);
  });

  it("keeps closed tickets readable without offering another reply", async () => {
    const ticket = { ...makeTicket(), status: "closed" };
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ticket: publicTicket(ticket) }) as Response);
    render(<SupportTicketsPage />);
    lookUp(ticket.ticketNumber, ticket.accessToken);
    expect(await screen.findByText(ticket.messages[0].body)).toBeInTheDocument();
    expect(screen.queryByLabelText("Add a reply")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reply" })).not.toBeInTheDocument();
  });

  it("reconciles a delivered reply after a network error and ignores a read started before the uncertainty", async () => {
    const ticket = makeTicket();
    const oldRefresh = deferred<ReturnType<typeof jsonResponse>>();
    const delivered = {
      ...publicTicket(ticket),
      updatedAt: "2026-01-12T10:02:00.000Z",
      messages: [...ticket.messages, {
        id: "delivered-reply", author: "user", body: "Delivered despite the network error",
        createdAt: "2026-01-12T10:02:00.000Z",
      }],
    };
    let reads = 0;
    localStorage.setItem(STORAGE_KEY, JSON.stringify([ticket]));
    vi.mocked(fetch).mockImplementation((_input, init) => {
      if (init?.method === "PUT") return Promise.reject(new TypeError("Connection lost after saving"));
      reads += 1;
      return reads === 1
        ? oldRefresh.promise as Promise<Response>
        : Promise.resolve(jsonResponse({ ticket: delivered }) as Response);
    });
    render(<SupportTicketsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Add a reply"), {
      target: { value: "Delivered despite the network error" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));

    expect(await screen.findByRole("status")).toHaveTextContent("We could not confirm whether your reply was saved.");
    expect(screen.getByRole("button", { name: "Send reply" })).toBeDisabled();
    expect(screen.getByLabelText("Add a reply")).toHaveValue("Delivered despite the network error");

    await act(async () => {
      oldRefresh.resolve(jsonResponse({
        ticket: { ...publicTicket(ticket), updatedAt: "2026-01-12T10:01:00.000Z" },
      }));
    });
    expect(screen.getByRole("button", { name: "Send reply" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Refresh this ticket");
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByText("Delivered despite the network error")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Send reply" })).toBeEnabled());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(savedTickets()[0].messages).toEqual(delivered.messages);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  });

  it.each(["invalid success", "service unavailable"])(
    "requires a new successful lookup before retrying after %s",
    async (failure) => {
      const ticket = makeTicket();
      localStorage.setItem(STORAGE_KEY, JSON.stringify([ticket]));
      vi.mocked(fetch).mockImplementation((_input, init) => Promise.resolve(
        init?.method === "PUT"
          ? failure === "invalid success"
            ? jsonResponse({ ticket: { ticketNumber: ticket.ticketNumber, status: "open" } }) as Response
            : jsonResponse({ error: "Unavailable" }, false, 503) as Response
          : jsonResponse({ ticket: publicTicket(ticket) }) as Response
      ));
      render(<SupportTicketsPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
      fireEvent.change(screen.getByLabelText("Add a reply"), { target: { value: "Keep this reply" } });
      fireEvent.click(screen.getByRole("button", { name: "Send reply" }));

      expect(await screen.findByRole("status")).toHaveTextContent("Your draft is still here.");
      expect(screen.getByRole("button", { name: "Send reply" })).toBeDisabled();
      lookUp(ticket.ticketNumber, ticket.accessToken);
      await waitFor(() => expect(screen.getByRole("button", { name: "Send reply" })).toBeEnabled());
      expect(screen.getByLabelText("Add a reply")).toHaveValue("Keep this reply");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    }
  );


  it("preserves a receipt created in another tab before this mounted page saves a refresh", async () => {
    const first = makeTicket("SUP-A");
    const newReceipt = makeTicket("SUP-NEW");
    localStorage.setItem(STORAGE_KEY, JSON.stringify([first]));
    vi.mocked(fetch).mockResolvedValue(jsonResponse({
      ticket: { ...publicTicket(first), status: "pending", updatedAt: "2026-01-12T10:01:00.000Z" },
    }) as Response);
    render(<SupportTicketsPage />);
    await screen.findByText(first.subject);

    // This page's state still contains only the first ticket. ContactForm in
    // another tab has just saved the second ticket's only access capability.
    localStorage.setItem(STORAGE_KEY, JSON.stringify([newReceipt, first]));
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));

    expect(await screen.findByText(newReceipt.subject)).toBeInTheDocument();
    await waitFor(() => expect(savedTickets()).toHaveLength(2));
    expect(savedTickets().find((ticket) => ticket.ticketNumber === newReceipt.ticketNumber)).toEqual(newReceipt);
    expect(savedTickets().find((ticket) => ticket.ticketNumber === first.ticketNumber)?.status).toBe("pending");
  });

  it("merges other tabs' storage events without discarding capabilities or creating write loops", async () => {
    const first = makeTicket("SUP-A");
    const second = makeTicket("SUP-B");
    localStorage.setItem(STORAGE_KEY, JSON.stringify([first]));
    render(<SupportTicketsPage />);
    await screen.findByText(first.subject);
    const incoming = JSON.stringify([second]);
    localStorage.setItem(STORAGE_KEY, incoming);
    const write = interceptStorageWrites();

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: STORAGE_KEY, newValue: incoming, storageArea: window.localStorage,
      }));
    });
    expect(await screen.findByText(second.subject)).toBeInTheDocument();
    await waitFor(() => expect(savedTickets()).toHaveLength(2));
    expect(savedTickets().find((ticket) => ticket.ticketNumber === first.ticketNumber)?.accessToken).toBe(first.accessToken);
    expect(savedTickets().find((ticket) => ticket.ticketNumber === second.ticketNumber)?.accessToken).toBe(second.accessToken);
    expect(write).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: STORAGE_KEY, newValue: incoming, storageArea: window.localStorage,
      }));
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

});

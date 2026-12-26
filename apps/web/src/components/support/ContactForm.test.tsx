/**
 * Tests for ContactForm component.
 *
 * Covers: form field rendering, validation, API submit,
 * success state, error handling, honeypot field.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ContactForm } from "./ContactForm";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockSuccess = vi.fn();
const mockError = vi.fn();
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: mockSuccess, error: mockError }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fillForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Name"), "Jane Doe");
  await user.type(screen.getByLabelText("Email"), "jane@example.com");
  await user.type(screen.getByLabelText("Subject"), "Help needed");
  await user.type(screen.getByLabelText("Message"), "I need help with my account.");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ContactForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn());
    // Clear localStorage
    if (typeof window !== "undefined") {
      window.localStorage.removeItem("jfpSupportTickets");
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("offers email instead of a form that cannot be sent on a site without storage", () => {
    vi.stubEnv("JFP_NO_STORAGE", "1");
    try {
      render(<ContactForm />);
      expect(screen.getByRole("link", { name: "Write an email" })).toHaveAttribute(
        "href",
        "mailto:support@jeffreysprompts.com"
      );
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // --- Rendering ---

  it("renders all required form fields", () => {
    render(<ContactForm />);

    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(screen.getByLabelText("Subject")).toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toBeInTheDocument();
  });

  it("renders category and priority selectors", () => {
    render(<ContactForm />);

    expect(screen.getByLabelText("Category")).toBeInTheDocument();
    expect(screen.getByLabelText("Priority")).toBeInTheDocument();
  });

  it("renders submit button", () => {
    render(<ContactForm />);

    expect(screen.getByText("Submit request")).toBeInTheDocument();
  });

  it("shows support email link", () => {
    render(<ContactForm />);

    expect(screen.getByText("support@jeffreysprompts.com")).toBeInTheDocument();
  });

  it("shows response time info", () => {
    render(<ContactForm />);

    expect(screen.getByText(/1 business day/)).toBeInTheDocument();
  });

  it("has attachments field disabled with Coming soon badge", () => {
    render(<ContactForm />);

    expect(screen.getByText("Coming soon")).toBeInTheDocument();
    const fileInput = screen.getByLabelText("Attachments (optional)");
    expect(fileInput).toBeDisabled();
  });

  // --- Honeypot ---

  it("renders honeypot company field hidden", () => {
    render(<ContactForm />);

    const companyInput = screen.getByLabelText("Company");
    const hiddenContainer = companyInput.closest("[aria-hidden='true']");
    expect(hiddenContainer).not.toBeNull();
  });

  // --- Validation ---

  it("submit button is disabled when form is empty", () => {
    render(<ContactForm />);

    const submitBtn = screen.getByText("Submit request");
    expect(submitBtn).toBeDisabled();
  });

  it("submit button becomes enabled when all fields filled", async () => {
    const user = userEvent.setup();
    render(<ContactForm />);

    await fillForm(user);

    const submitBtn = screen.getByText("Submit request");
    expect(submitBtn).not.toBeDisabled();
  });

  // --- Submit ---

  it("calls fetch POST on submit", async () => {
    const user = userEvent.setup();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          ticket: {
            ticketNumber: "TK-001",
            accessToken: "abc123",
            status: "open",
            createdAt: "2026-01-01T00:00:00Z",
          },
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<ContactForm />);

    await fillForm(user);
    fireEvent.click(screen.getByText("Submit request"));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/support/tickets",
        expect.objectContaining({ method: "POST" })
      );
    });
  });

  it("shows success state after successful submit", async () => {
    const user = userEvent.setup();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          ticket: {
            ticketNumber: "TK-002",
            accessToken: "token456",
            status: "open",
            createdAt: "2026-01-01T00:00:00Z",
          },
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<ContactForm />);

    await fillForm(user);
    fireEvent.click(screen.getByText("Submit request"));

    await waitFor(() => {
      expect(screen.getByText("We received your request.")).toBeInTheDocument();
    });

    expect(screen.getByText("TK-002")).toBeInTheDocument();
    expect(screen.getByText("Submit another request")).toBeInTheDocument();
  });

  it("shows error toast on API failure", async () => {
    const user = userEvent.setup();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: "Enter a valid email address." }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<ContactForm />);

    await fillForm(user);
    fireEvent.click(screen.getByText("Submit request"));

    await waitFor(() => {
      expect(mockError).toHaveBeenCalledWith("Enter a valid email address.");
    });
    expect(screen.queryByRole("link", { name: "Send it by email instead" })).not.toBeInTheDocument();
  });

  it.each([
    ["the server cannot take it", () => Promise.resolve({ ok: false, status: 503, json: async () => ({ error: "Support requests are temporarily unavailable." }) })],
    ["the network fails", () => Promise.reject(new Error("Network error"))],
  ])("keeps the message and offers to send it by email when %s", async (_case, reply) => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(reply));

    render(<ContactForm />);

    await fillForm(user);
    fireEvent.click(screen.getByText("Submit request"));

    const link = await screen.findByRole("link", { name: "Send it by email instead" });
    expect(link).toHaveAttribute("href", "mailto:support@jeffreysprompts.com?subject=Help%20needed&body=I%20need%20help%20with%20my%20account.");
    expect(screen.getByLabelText("Message")).toHaveValue("I need help with my account.");
  });

  it("can submit another request after success", async () => {
    const user = userEvent.setup();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          ticket: {
            ticketNumber: "TK-003",
            accessToken: "t3",
            status: "open",
            createdAt: "2026-01-01T00:00:00Z",
          },
        }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<ContactForm />);

    await fillForm(user);
    fireEvent.click(screen.getByText("Submit request"));

    await waitFor(() => {
      expect(screen.getByText("Submit another request")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("Submit another request"));

    // Back to form view
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
  });

  it("keeps the accepted receipt and capability visible when local storage is full", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ticket: {
          ticketNumber: "SUP-STORAGE",
          accessToken: "save-this-access-token",
          status: "open",
          createdAt: "2026-01-12T10:00:00.000Z",
        },
      }),
    } as Response);
    const storage = window.localStorage;
    vi.spyOn(window, "localStorage", "get").mockReturnValue(new Proxy(storage, {
      get(target, property) {
        if (property === "setItem") return () => { throw new Error("Storage quota exceeded"); };
        return Reflect.get(target, property);
      },
    }));
    const user = userEvent.setup();
    render(<ContactForm />);
    await fillForm(user);
    fireEvent.click(screen.getByRole("button", { name: "Submit request" }));

    expect(await screen.findByText("We received your request.")).toBeInTheDocument();
    expect(screen.getByText("SUP-STORAGE")).toBeInTheDocument();
    expect(screen.getByText("save-this-access-token")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Your request was received, but this browser could not save it.");
    expect(mockSuccess).toHaveBeenCalledWith("Support request submitted.");
    expect(mockError).not.toHaveBeenCalled();
    expect(screen.queryByText(/confirmation email will follow/i)).not.toBeInTheDocument();
  });

  it("sends only one request for repeated submits while the first is pending", async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    vi.mocked(fetch).mockReturnValue(pending);
    const user = userEvent.setup();
    render(<ContactForm />);
    await fillForm(user);
    const form = screen.getByLabelText("Name").closest("form")!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.getByLabelText("Message")).toBeDisabled();

    await act(async () => {
      resolve({
        ok: true,
        json: async () => ({
          ticket: {
            ticketNumber: "SUP-ONCE",
            accessToken: "one-capability",
            status: "open",
            createdAt: "2026-01-12T10:00:00.000Z",
          },
        }),
      } as Response);
    });
    expect(screen.getByText("SUP-ONCE")).toBeInTheDocument();
    expect(mockSuccess).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem("jfpSupportTickets") ?? "[]")).toHaveLength(1);
  });

  it("preserves all form fields when the service rejects a request", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      json: async () => ({ error: "Please try again later." }),
    } as Response);
    const user = userEvent.setup();
    render(<ContactForm />);
    await fillForm(user);
    fireEvent.click(screen.getByRole("button", { name: "Submit request" }));

    await waitFor(() => expect(mockError).toHaveBeenCalledWith("Please try again later."));
    expect(screen.getByLabelText("Name")).toHaveValue("Jane Doe");
    expect(screen.getByLabelText("Email")).toHaveValue("jane@example.com");
    expect(screen.getByLabelText("Subject")).toHaveValue("Help needed");
    expect(screen.getByLabelText("Message")).toHaveValue("I need help with my account.");
    expect(screen.getByRole("button", { name: "Submit request" })).toBeEnabled();
    expect(localStorage.getItem("jfpSupportTickets")).toBeNull();
  });

  it("does not discard the draft or show an unusable receipt when access details are missing", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ ticket: { ticketNumber: "SUP-INCOMPLETE", status: "open" } }),
    } as Response);
    const user = userEvent.setup();
    render(<ContactForm />);
    await fillForm(user);
    fireEvent.click(screen.getByRole("button", { name: "Submit request" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The server did not return your ticket access details.");
    expect(screen.getByLabelText("Message")).toHaveValue("I need help with my account.");
    expect(screen.queryByText("We received your request.")).not.toBeInTheDocument();
    expect(mockSuccess).not.toHaveBeenCalled();
    expect(localStorage.getItem("jfpSupportTickets")).toBeNull();
  });

  it("explains the actual ticket-and-token follow-up flow instead of promising an email", () => {
    render(<ContactForm />);
    expect(screen.getByText("Save the ticket number and access token shown after submitting.")).toBeInTheDocument();
    expect(screen.queryByText(/We will email you a confirmation/i)).not.toBeInTheDocument();
  });

});

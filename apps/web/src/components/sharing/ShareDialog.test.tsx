/**
 * Tests for ShareDialog component.
 *
 * Covers: create flow, existing share display, copy, revoke,
 * social share, password toggle, sharing a prompt's own address.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render as renderWithProviders, screen, fireEvent, waitFor } from "@testing-library/react";
import { ToastProvider } from "@/components/ui/toast";
import { ShareDialog, type ShareLink } from "./ShareDialog";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockCopy = vi.fn().mockResolvedValue({ success: true });
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => mockCopy(...args),
}));

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const existingShare: ShareLink = {
  linkCode: "abc123",
  url: "https://jeffreysprompts.com/s/abc123",
  password: null,
  isPasswordProtected: false,
  expiresAt: null,
  viewCount: 42,
  createdAt: "2026-01-01T00:00:00Z",
};

const defaultProps = {
  open: true,
  onOpenChange: vi.fn(),
  contentType: "prompt" as const,
  contentId: "idea-wizard",
  contentTitle: "The Idea Wizard",
};

function render(ui: React.ReactElement) {
  return renderWithProviders(ui, { wrapper: ToastProvider });
}

const collectionProps = {
  ...defaultProps,
  contentType: "collection" as const,
  contentId: "basket",
  contentTitle: "My prompt collection",
  collection: { title: "My prompt collection", promptIds: ["robot-mode-maker", "idea-wizard"] },
};
const workflowProps = {
  ...defaultProps, contentType: "workflow" as const, contentId: "team-review", contentTitle: "Team review",
  workflow: {
    id: "team-review", title: "Team review", description: "Repeat the review", whenToUse: [],
    steps: [
      { id: "first", promptId: "idea-wizard", note: "First pass" },
      { id: "again", promptId: "idea-wizard", note: "Use the first findings" },
    ],
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ShareDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("offers a prompt's own address, and no stored link, on a site without storage", () => {
    vi.stubEnv("JFP_NO_STORAGE", "1");
    try {
      render(<ShareDialog {...defaultProps} />);
      expect(screen.getByRole("textbox", { name: "Share link" })).toHaveValue(
        `${window.location.origin}/prompts/idea-wizard`
      );
      expect(screen.queryByText("Password protection")).not.toBeInTheDocument();
      expect(screen.queryByText("Create Share Link")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // --- Create flow (no existing share) ---

  it.each(["private-inputs", "duplicate-steps", "oversized-note"])("blocks invalid workflow definitions (%s) before creating a link", (invalid) => {
    const workflow = structuredClone(workflowProps.workflow);
    if (invalid === "private-inputs") Object.assign(workflow, { inputs: { variables: { PRIVATE: "session data" } } });
    else if (invalid === "duplicate-steps") workflow.steps[1].id = workflow.steps[0].id;
    else workflow.steps[0].note = "n".repeat(4001);
    render(<ShareDialog {...workflowProps} workflow={workflow} />);
    const create = screen.getByRole("button", { name: "Create Share Link" });
    expect(create).toBeDisabled();
    fireEvent.click(create);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retries the same validated workflow after a failed creation", async () => {
    const onShareCreated = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "Storage temporarily unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ linkCode: "workflow-retry", url: "https://jeffreysprompts.com/share/workflow-retry", contentId: "snapshot-id", expiresAt: null }));
    vi.stubGlobal("fetch", fetch);
    render(<ShareDialog {...workflowProps} onShareCreated={onShareCreated} />);
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));
    await screen.findByText("Storage temporarily unavailable");
    expect(onShareCreated).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));
    await waitFor(() => expect(onShareCreated).toHaveBeenCalledOnce());
    expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body);
    expect(JSON.parse(fetch.mock.calls[1][1].body).workflow).toEqual(workflowProps.workflow);
    expect(onShareCreated).toHaveBeenCalledWith(expect.objectContaining({ contentId: "snapshot-id", contentTitle: "Team review" }));
  });

  it("shows create form when no existing share", () => {
    render(<ShareDialog {...defaultProps} />);
    expect(screen.getByText("Create Share Link")).toBeInTheDocument();
  });

  it("shows password toggle in create flow", () => {
    render(<ShareDialog {...defaultProps} />);
    expect(screen.getByText("Password protection")).toBeInTheDocument();
  });

  it("shows expiration selector in create flow", () => {
    render(<ShareDialog {...defaultProps} />);
    expect(screen.getByText("Link expiration")).toBeInTheDocument();
  });

  it("shows title and description", () => {
    render(<ShareDialog {...defaultProps} />);
    expect(screen.getByText(/Share Prompt/)).toBeInTheDocument();
    expect(screen.getByText(/The Idea Wizard/)).toBeInTheDocument();
  });

  it("calls fetch when create button clicked", async () => {
    const onShareCreated = vi.fn();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ linkCode: "new123", url: "https://jeffreysprompts.com/s/new123", expiresAt: null }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<ShareDialog {...defaultProps} onShareCreated={onShareCreated} />);

    const createBtn = screen.getByText("Create Share Link");
    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith("/api/share", expect.objectContaining({ method: "POST" }));
    });
  });

  it("requires a collection name and enabled password before creating the ordered selection", async () => {
    const onShareCreated = vi.fn();
    const fetch = vi.fn().mockResolvedValue(Response.json({
      linkCode: "collection12",
      url: "https://jeffreysprompts.com/share/collection12",
      contentId: "e5585443-8c23-4bd1-9f15-6456791d914f",
      expiresAt: null,
    }));
    vi.stubGlobal("fetch", fetch);
    render(<ShareDialog {...collectionProps} onShareCreated={onShareCreated} />);

    const title = screen.getByRole("textbox", { name: "Collection name" });
    const create = screen.getByRole("button", { name: "Create Share Link" });
    fireEvent.change(title, { target: { value: "   " } });
    expect(create).toBeDisabled();
    fireEvent.click(create);
    expect(fetch).not.toHaveBeenCalled();

    fireEvent.change(title, { target: { value: "  Release preparation  " } });
    fireEvent.click(screen.getByRole("switch", { name: "Password protection" }));
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("Enter a password"), { target: { value: "   " } });
    expect(create).toBeDisabled();
    fireEvent.click(create);
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText("Enter a password"), { target: { value: "release-passphrase" } });
    expect(create).not.toBeDisabled();
    fireEvent.click(create);

    await waitFor(() => expect(onShareCreated).toHaveBeenCalledWith(expect.objectContaining({
      linkCode: "collection12",
      contentId: "e5585443-8c23-4bd1-9f15-6456791d914f",
      contentTitle: "Release preparation",
      isPasswordProtected: true,
    })));
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe("/api/share");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      contentType: "collection", contentId: "basket",
      collection: { title: "Release preparation", promptIds: ["robot-mode-maker", "idea-wizard"] },
      password: "release-passphrase", expiresIn: null,
    });
  });

  it("preserves collection details, password, and expiration when creation fails and is retried", async () => {
    const onShareCreated = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "Sharing temporarily unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({
        linkCode: "retriedShare", url: "https://jeffreysprompts.com/share/retriedShare",
        contentId: "e5585443-8c23-4bd1-9f15-6456791d914f", expiresAt: "2026-12-10T00:00:00.000Z",
      }));
    vi.stubGlobal("fetch", fetch);
    render(<ShareDialog {...collectionProps} onShareCreated={onShareCreated} />);

    fireEvent.change(screen.getByRole("textbox", { name: "Collection name" }), { target: { value: "Review checklist" } });
    fireEvent.click(screen.getByRole("switch", { name: "Password protection" }));
    fireEvent.change(screen.getByPlaceholderText("Enter a password"), { target: { value: "review-passphrase" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "7 days" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));

    await screen.findByText("Sharing temporarily unavailable");
    expect(onShareCreated).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Collection name" })).toHaveValue("Review checklist");
    expect(screen.getByPlaceholderText("Enter a password")).toHaveValue("review-passphrase");
    expect(screen.getByRole("combobox")).toHaveTextContent("7 days");
    expect(screen.getByRole("button", { name: "Create Share Link" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));

    await waitFor(() => expect(onShareCreated).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].body).toBe(fetch.mock.calls[0][1].body);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
      collection: { title: "Review checklist", promptIds: ["robot-mode-maker", "idea-wizard"] },
      password: "review-passphrase", expiresIn: 7,
    });
  });

  // --- Existing share ---

  it("shows share URL when existing share provided", () => {
    render(<ShareDialog {...defaultProps} existingShare={existingShare} />);
    const input = screen.getByDisplayValue("https://jeffreysprompts.com/s/abc123");
    expect(input).toBeInTheDocument();
  });

  it("shows view count for existing share", () => {
    render(<ShareDialog {...defaultProps} existingShare={existingShare} />);
    expect(screen.getByText("42 views")).toBeInTheDocument();
  });

  it("shows revoke button for existing share", () => {
    render(<ShareDialog {...defaultProps} existingShare={existingShare} />);
    expect(screen.getByText("Revoke Link")).toBeInTheDocument();
  });

  it("shows social share buttons for existing share", () => {
    render(<ShareDialog {...defaultProps} existingShare={existingShare} />);
    expect(screen.getByText("Twitter")).toBeInTheDocument();
    expect(screen.getByText("LinkedIn")).toBeInTheDocument();
  });

  it("does not show social share before a collection has a link", () => {
    render(<ShareDialog {...collectionProps} />);
    expect(screen.queryByText("Share on Social")).not.toBeInTheDocument();
  });

  // --- Copy link ---

  it("copies link when copy button clicked", async () => {
    render(<ShareDialog {...defaultProps} existingShare={existingShare} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    await waitFor(() => {
      expect(mockCopy).toHaveBeenCalledWith("https://jeffreysprompts.com/s/abc123");
    });
  });

  it("shares a prompt's own address without asking the server, also after creating a link failed", async () => {
    const address = `${window.location.origin}/prompts/idea-wizard`;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Storage unavailable" }, { status: 503 })));
    render(<ShareDialog {...defaultProps} />);
    expect(screen.getByRole("textbox", { name: "Share link" })).toHaveValue(address);
    expect(fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));
    await screen.findByText("Storage unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith(address));
    expect(screen.queryByText(/Only you can see|Private/)).not.toBeInTheDocument();
  });

  // --- Revoke ---

  it("calls fetch DELETE when revoke clicked", async () => {
    const onShareRevoked = vi.fn();
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    vi.stubGlobal("fetch", mockFetch);

    render(<ShareDialog {...defaultProps} existingShare={existingShare} onShareRevoked={onShareRevoked} />);

    const revokeBtn = screen.getByText("Revoke Link");
    fireEvent.click(revokeBtn);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/share/abc123",
        expect.objectContaining({ method: "DELETE" })
      );
    });
  });

  // --- Password protection ---

  it("shows password protected indicator when share has password", () => {
    const shareWithPassword: ShareLink = {
      ...existingShare,
      password: null,
      isPasswordProtected: true,
    };
    render(<ShareDialog {...defaultProps} existingShare={shareWithPassword} />);
    expect(screen.getByText("Password protected")).toBeInTheDocument();
  });

  it("resets create-form state when an existing protected share is cleared", () => {
    const shareWithPassword: ShareLink = {
      ...existingShare,
      password: null,
      isPasswordProtected: true,
    };

    const { rerender } = render(
      <ShareDialog {...defaultProps} existingShare={shareWithPassword} />
    );

    rerender(<ShareDialog {...defaultProps} existingShare={null} />);

    expect(screen.getByText("Create Share Link")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Enter a password")).not.toBeInTheDocument();
  });

  // --- Close button ---

  it("calls onOpenChange when close clicked", () => {
    const onOpenChange = vi.fn();
    render(<ShareDialog {...defaultProps} onOpenChange={onOpenChange} />);

    const closeBtn = screen.getByText("Close");
    fireEvent.click(closeBtn);

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

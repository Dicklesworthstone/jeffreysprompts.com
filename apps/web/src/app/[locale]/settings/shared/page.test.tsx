import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import SharedLinksPage from "./page";

const mockSuccess = vi.fn();
const mockError = vi.fn();

vi.mock("next-intl", () => ({
  useLocale: () => "en",
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...rest
  }: {
    children: React.ReactNode;
    href: string;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: mockSuccess, error: mockError }),
}));

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));

function ownerLink(overrides: Record<string, unknown> = {}) {
  return {
    code: "ownedShare123",
    contentType: "collection",
    contentId: "e5585443-8c23-4bd1-9f15-6456791d914f",
    contentTitle: "Release preparation",
    viewCount: 3,
    isPasswordProtected: true,
    expiresAt: null,
    isExpired: false,
    isActive: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    url: "https://jeffreysprompts.com/share/ownedShare123",
    ...overrides,
  };
}

describe("SharedLinksPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("shows the owner's named protected collection and revokes its share code", async () => {
    const link = ownerLink();
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ links: [link] }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    vi.stubGlobal("fetch", mockFetch);

    render(<SharedLinksPage />);

    await screen.findByText("Release preparation");
    expect(screen.getByText("Protected")).toBeInTheDocument();
    expect(screen.getByText("collection")).toBeInTheDocument();
    expect(screen.queryByText(link.contentId)).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Enter password")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Revoke link"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith(
      "/api/share/ownedShare123", { method: "DELETE" }
    ));
    await waitFor(() => expect(screen.queryByText("Release preparation")).not.toBeInTheDocument());
    await waitFor(() => expect(mockSuccess).toHaveBeenCalledWith(
      "Link revoked", "The share link is no longer active", { duration: 3000 }
    ));
  });

  it("uses current server titles and falls back to catalog titles for older responses", async () => {
    const prompt = prompts[0];
    const links = [
      ownerLink({ code: "freshTitle12", contentType: "prompt", contentId: prompt.id, contentTitle: "Updated title from server" }),
      ownerLink({ code: "legacyTitle1", contentType: "prompt", contentId: prompt.id, contentTitle: undefined }),
      ownerLink({ code: "inactive1234", contentTitle: "Revoked selection", isActive: false }),
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ links })));

    render(<SharedLinksPage />);

    await screen.findByText("Updated title from server");
    expect(screen.getByText(prompt.title)).toBeInTheDocument();
    expect(screen.queryByText("Revoked selection")).not.toBeInTheDocument();
    expect(screen.getAllByTitle("Revoke link")).toHaveLength(2);
  });

  it("does not show a success toast when refresh fails", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ links: [] }),
      })
      .mockRejectedValueOnce(new Error("network failure"));

    vi.stubGlobal("fetch", mockFetch);

    render(<SharedLinksPage />);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Refresh" })).not.toBeDisabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockError).toHaveBeenCalledWith(
        "Failed to load share links",
        "Please try again later"
      );
    });

    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it("shows a success toast when refresh succeeds", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ links: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ links: [] }),
      });

    vi.stubGlobal("fetch", mockFetch);

    render(<SharedLinksPage />);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Refresh" })).not.toBeDisabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => {
      expect(mockSuccess).toHaveBeenCalledWith("Share links refreshed");
    });
  });
});

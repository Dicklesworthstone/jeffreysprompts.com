/**
 * Unit tests for BasketSidebar component
 *
 * Tests rendering states (open/closed, empty/populated), user interactions
 * (close, remove item, clear basket), and export functionality.
 * Philosophy: Minimal mocks - only URL object methods for download tests.
 *
 * @see @/components/BasketSidebar.tsx
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BasketProvider } from "@/contexts/basket-context";
import { RegistryProvider } from "@/contexts/registry-context";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { ToastProvider } from "@/components/ui/toast";
import { BasketSidebar } from "./BasketSidebar";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

// Real prompt IDs from the registry
const REAL_PROMPT_IDS = ["idea-wizard", "readme-reviser", "robot-mode-maker"];

// Mock URL.createObjectURL and URL.revokeObjectURL for download tests
const mockCreateObjectURL = vi.fn().mockReturnValue("blob:mock-url");
const mockRevokeObjectURL = vi.fn();
Object.defineProperty(URL, "createObjectURL", { value: mockCreateObjectURL });
Object.defineProperty(URL, "revokeObjectURL", { value: mockRevokeObjectURL });

// Wrapper with all providers
function TestWrapper({ children }: { children: React.ReactNode }) {
  return (
    <BasketProvider>
      <ToastProvider>{children}</ToastProvider>
    </BasketProvider>
  );
}

// Helper to seed localStorage with basket items before render
function seedBasket(promptIds: string[]) {
  localStorage.setItem("jfp-basket", JSON.stringify(promptIds));
}

function updateBasketFromAnotherTab(promptIds: string[]) {
  const newValue = JSON.stringify(promptIds);
  act(() => {
    localStorage.setItem("jfp-basket", newValue);
    window.dispatchEvent(new StorageEvent("storage", { key: "jfp-basket", newValue }));
  });
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

function createdCollection(linkCode: string) {
  return Response.json({
    linkCode,
    url: `https://jeffreysprompts.com/share/${linkCode}`,
    contentId: "e5585443-8c23-4bd1-9f15-6456791d914f",
    expiresAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
}

describe("BasketSidebar", () => {
  const mockOnClose = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockOnClose.mockClear();
    mockCreateObjectURL.mockClear();
    mockRevokeObjectURL.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("visibility states", () => {
    it("renders nothing when isOpen is false", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={false} onClose={mockOnClose} />
        </TestWrapper>
      );

      // AnimatePresence removes the sidebar when closed
      const sidebar = document.querySelector("aside");
      expect(sidebar).toBeNull();
    });

    it("renders sidebar when isOpen is true", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const sidebar = document.querySelector("aside");
      expect(sidebar).toBeInTheDocument();
    });

    it("shows backdrop when open", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const backdrop = document.querySelector('[aria-hidden="true"]');
      expect(backdrop).toBeInTheDocument();
    });

    it("has no backdrop when closed", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={false} onClose={mockOnClose} />
        </TestWrapper>
      );

      const backdrop = document.querySelector('[aria-hidden="true"]');
      expect(backdrop).toBeNull();
    });
  });

  describe("empty basket state", () => {
    it("shows empty message when basket is empty", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText("Empty Basket")).toBeInTheDocument();
    });

    it("shows count of zero items", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText(/0 Item/)).toBeInTheDocument();
    });

    it("does not show export actions when empty", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(
        screen.queryByRole("button", { name: /md files/i })
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /skills zip/i })
      ).not.toBeInTheDocument();
    });
  });

  describe("populated basket state", () => {
    it("shows items in basket", () => {
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText("The Idea Wizard")).toBeInTheDocument();
    });

    it("shows correct count for multiple items", () => {
      seedBasket(REAL_PROMPT_IDS.slice(0, 2));
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText(/2 Items/)).toBeInTheDocument();
    });

    it("shows export action buttons when items present", () => {
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(
        screen.getByText("Copy Install Command")
      ).toBeInTheDocument();
      expect(screen.getByText("MD Files")).toBeInTheDocument();
      expect(screen.getByText("Skills ZIP")).toBeInTheDocument();
      expect(screen.getByText("Clear All")).toBeInTheDocument();
    });

    it("displays category for each item", () => {
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText("ideation")).toBeInTheDocument();
    });
  });

  describe("close interactions", () => {
    it("calls onClose when close button clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      // Find the close button (the X icon button in the header)
      const closeButtons = screen.getAllByRole("button");
      const closeButton = closeButtons[0]; // First button is the header close

      await user.click(closeButton);

      expect(mockOnClose).toHaveBeenCalledTimes(1);
    });

    it("calls onClose when backdrop clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const backdrop = document.querySelector('[aria-hidden="true"]');
      expect(backdrop).toBeInTheDocument();

      await user.click(backdrop!);

      expect(mockOnClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("remove item interaction", () => {
    it("has remove button for each item", () => {
      seedBasket(REAL_PROMPT_IDS.slice(0, 2));
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      // Should have 2 items initially
      expect(screen.getByText(/2 Items/)).toBeInTheDocument();

      // Find remove buttons in the list items
      const listItems = screen.getAllByRole("listitem");
      expect(listItems).toHaveLength(2);

      // Each item should have a remove button
      const removeButtons = document.querySelectorAll(
        'li button[data-variant="ghost"]'
      );
      expect(removeButtons).toHaveLength(2);
    });

    it("remove button is clickable", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      seedBasket(REAL_PROMPT_IDS.slice(0, 2));
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const removeButtons = document.querySelectorAll(
        'li button[data-variant="ghost"]'
      );

      // Click should not throw
      await user.click(removeButtons[0]);
    });
  });

  describe("clear basket interaction", () => {
    it("clears all items when clear button clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      seedBasket(REAL_PROMPT_IDS.slice(0, 2));
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText(/2 Items/)).toBeInTheDocument();

      const clearButton = screen.getByText("Clear All").closest("button")!;
      await user.click(clearButton);

      // Should show empty state now
      expect(screen.getByText("Empty Basket")).toBeInTheDocument();
      expect(screen.getByText(/0 Item/)).toBeInTheDocument();
    });
  });

  describe("copy install command", () => {
    // Note: Clipboard API testing in happy-dom is limited - we verify button exists and is clickable
    it("has copy install command button that can be clicked", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      seedBasket([REAL_PROMPT_IDS[0]]);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const copyButton = screen.getByText("Copy Install Command").closest("button")!;
      expect(copyButton).toBeInTheDocument();

      // Click should not throw
      await user.click(copyButton);
    });

    it("has copy button when multiple items in basket", () => {
      seedBasket(REAL_PROMPT_IDS.slice(0, 2));
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const copyButton = screen.getByText("Copy Install Command").closest("button");
      expect(copyButton).toBeInTheDocument();
    });
  });

  describe("collection sharing", () => {
    it("creates a named protected selection, reopens the same link, and recreates after revocation", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const ids = [REAL_PROMPT_IDS[2], REAL_PROMPT_IDS[0]];
      const fetch = vi.fn()
        .mockResolvedValueOnce(createdCollection("firstShare12"))
        .mockResolvedValueOnce(Response.json({ success: true }))
        .mockResolvedValueOnce(createdCollection("replacement1"));
      vi.stubGlobal("fetch", fetch);
      seedBasket(ids);
      render(<TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>);

      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      expect(screen.getByRole("dialog", { name: "Share Collection" })).toBeInTheDocument();
      await user.clear(screen.getByRole("textbox", { name: "Collection name" }));
      await user.type(screen.getByRole("textbox", { name: "Collection name" }), "  Release planning  ");
      await user.click(screen.getByRole("switch", { name: "Password protection" }));
      await user.type(screen.getByPlaceholderText("Enter a password"), "team-passphrase");
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "7 days" }), { key: "Enter" });
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));

      await screen.findByDisplayValue("https://jeffreysprompts.com/share/firstShare12");
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe("/api/share");
      expect(fetch.mock.calls[0][1].method).toBe("POST");
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
        contentType: "collection", contentId: "basket",
        collection: { title: "Release planning", promptIds: ids },
        password: "team-passphrase", expiresIn: 7,
      });
      expect(screen.getByText("Password protected")).toBeInTheDocument();
      expect(screen.getByText('Create a shareable link for "Release planning"')).toBeInTheDocument();

      await user.click(screen.getByText("Close", { selector: "button" }));
      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/firstShare12")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Create Share Link" })).not.toBeInTheDocument();
      expect(fetch).toHaveBeenCalledOnce();

      await user.click(screen.getByRole("button", { name: "Revoke Link" }));
      await screen.findByRole("button", { name: "Create Share Link" });
      expect(fetch).toHaveBeenNthCalledWith(2, "/api/share/firstShare12", expect.objectContaining({ method: "DELETE" }));
      expect(screen.queryByDisplayValue("https://jeffreysprompts.com/share/firstShare12")).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Enter a password")).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));
      await screen.findByDisplayValue("https://jeffreysprompts.com/share/replacement1");
      expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({
        collection: { promptIds: ids }, password: null, expiresIn: null,
      });
    });

    it("keeps the newer selection's link when an earlier creation completes late", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const earlier = deferredResponse();
      const fetch = vi.fn()
        .mockReturnValueOnce(earlier.promise)
        .mockResolvedValueOnce(createdCollection("newSelection"));
      vi.stubGlobal("fetch", fetch);
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(<TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>);

      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));
      expect(screen.getByRole("button", { name: "Creating..." })).toBeDisabled();

      updateBasketFromAnotherTab([REAL_PROMPT_IDS[1], REAL_PROMPT_IDS[2]]);
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));
      await screen.findByDisplayValue("https://jeffreysprompts.com/share/newSelection");
      expect(JSON.parse(fetch.mock.calls[1][1].body).collection.promptIds).toEqual([REAL_PROMPT_IDS[1], REAL_PROMPT_IDS[2]]);

      await act(async () => { earlier.resolve(createdCollection("oldSelection")); });

      expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/newSelection")).toBeInTheDocument();
      expect(screen.queryByDisplayValue("https://jeffreysprompts.com/share/oldSelection")).not.toBeInTheDocument();
      await user.click(screen.getByText("Close", { selector: "button" }));
      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/newSelection")).toBeInTheDocument();
    });

    it("keeps the newer selection's link when an earlier revocation completes late", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const revocation = deferredResponse();
      const fetch = vi.fn()
        .mockResolvedValueOnce(createdCollection("oldSelection"))
        .mockReturnValueOnce(revocation.promise)
        .mockResolvedValueOnce(createdCollection("newSelection"));
      vi.stubGlobal("fetch", fetch);
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(<TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>);

      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));
      await screen.findByDisplayValue("https://jeffreysprompts.com/share/oldSelection");
      await user.click(screen.getByRole("button", { name: "Revoke Link" }));
      expect(fetch).toHaveBeenNthCalledWith(2, "/api/share/oldSelection", expect.objectContaining({ method: "DELETE" }));

      updateBasketFromAnotherTab([REAL_PROMPT_IDS[1]]);
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));
      await screen.findByDisplayValue("https://jeffreysprompts.com/share/newSelection");
      await act(async () => { revocation.resolve(Response.json({ success: true })); });

      expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/newSelection")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Create Share Link" })).not.toBeInTheDocument();
      await user.click(screen.getByText("Close", { selector: "button" }));
      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      expect(screen.getByDisplayValue("https://jeffreysprompts.com/share/newSelection")).toBeInTheDocument();
    });

    it("requires unavailable basket members to be removed before sharing", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      seedBasket([REAL_PROMPT_IDS[0], "unavailable-selection-member"]);
      render(<TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>);

      const share = screen.getByRole("button", { name: "Share Collection" });
      expect(share).toBeDisabled();
      await user.click(share);
      expect(screen.queryByRole("dialog", { name: "Share Collection" })).not.toBeInTheDocument();
      expect(fetch).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Remove unavailable-selection-member from basket" }));
      expect(screen.getByRole("button", { name: "Share Collection" })).not.toBeDisabled();
    });

    it("blocks 51 available prompts and allows sharing after reducing the selection to 50", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const catalog = Array.from({ length: 51 }, (_, index) => ({
        ...prompts[0], id: `selection-prompt-${index}`, title: `Selection prompt ${index}`,
      }));
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({
          schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
          prompts: catalog, meta: { promptCount: catalog.length },
        }))
        .mockResolvedValueOnce(createdCollection("maxSelection"));
      vi.stubGlobal("fetch", fetch);
      seedBasket(catalog.map((prompt) => prompt.id));
      render(
        <RegistryProvider>
          <TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>
        </RegistryProvider>
      );
      await screen.findByText("Selection prompt 50");
      expect(screen.queryByText("Unavailable in this catalog")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Share Collection" })).toBeDisabled();
      expect(screen.getByText("Choose up to 50 prompts to share as one collection.")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      expect(fetch).toHaveBeenCalledOnce();

      await user.click(screen.getByRole("button", { name: "Remove Selection prompt 50 from basket" }));
      await user.click(screen.getByRole("button", { name: "Share Collection" }));
      await user.click(screen.getByRole("button", { name: "Create Share Link" }));
      await screen.findByDisplayValue("https://jeffreysprompts.com/share/maxSelection");
      expect(JSON.parse(fetch.mock.calls[1][1].body).collection.promptIds).toEqual(catalog.slice(0, 50).map((prompt) => prompt.id));
    });
  });

  describe("header content", () => {
    it("shows basket title and icon", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText("Your Basket")).toBeInTheDocument();
    });
  });

  describe("download buttons", () => {
    it("downloads refreshed basket content locally after the network becomes unavailable", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const freshPrompt = {
        ...prompts[0], id: "fresh-offline-prompt", title: "Fresh offline prompt",
        content: "This newly published prompt must remain exportable without network access.",
      };
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({
          schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
          prompts: [freshPrompt], meta: { promptCount: 1 },
        }))
        .mockRejectedValue(new TypeError("offline"));
      vi.stubGlobal("fetch", fetch);
      seedBasket([freshPrompt.id]);
      render(
        <RegistryProvider>
          <TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>
        </RegistryProvider>
      );
      await waitFor(() => expect(screen.getByText(freshPrompt.title)).toBeInTheDocument());

      await user.click(screen.getByRole("button", { name: "MD Files" }));

      await waitFor(() => expect(mockCreateObjectURL).toHaveBeenCalledOnce());
      const blob = mockCreateObjectURL.mock.calls[0][0] as Blob;
      expect(await blob.text()).toContain(freshPrompt.content);
      expect(fetch).toHaveBeenCalledOnce();
    });

    it("has markdown download button", () => {
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const mdButton = screen.getByText("MD Files").closest("button")!;
      expect(mdButton).toBeInTheDocument();
      expect(mdButton).not.toBeDisabled();
    });

    it("has skills download button", () => {
      seedBasket([REAL_PROMPT_IDS[0]]);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const skillsButton = screen.getByText("Skills ZIP").closest("button")!;
      expect(skillsButton).toBeInTheDocument();
      expect(skillsButton).not.toBeDisabled();
    });
  });

  describe("prepared basket exports", () => {
    const template: Prompt = {
      ...prompts[0], id: "basket-preparation", title: "Basket preparation",
      content: "Prepare {{PROJECT}} carefully before releasing.",
      variables: [{ name: "PROJECT", label: "Project", type: "text", required: true }],
    };
    const another: Prompt = { ...template, id: "basket-follow-up", title: "Follow-up preparation" };

    function loadCatalog() {
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({
        schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
        prompts: [template, another], meta: { promptCount: 2 },
      })).mockRejectedValue(new TypeError("offline"));
      vi.stubGlobal("fetch", fetch);
      return fetch;
    }

    it("prepares the current basket offline while retaining original template downloads", async () => {
      const fetch = loadCatalog();
      seedBasket([template.id]);
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      render(<RegistryProvider><TestWrapper>
        <BasketSidebar isOpen onClose={mockOnClose} />
      </TestWrapper></RegistryProvider>);
      const prepare = screen.getByRole("button", { name: "Prepare Prompts" });
      await waitFor(() => expect(prepare).toBeEnabled());
      fireEvent.click(prepare);
      await screen.findByRole("dialog", { name: "Prepare your basket" });
      const download = screen.getByRole("button", { name: "Download prepared Markdown" });
      expect(download).toBeDisabled();
      fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Project" }), { target: { value: "Private release" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Step 1 additional context" }), { target: { value: "Local review notes" } });
      expect(download).toBeEnabled();
      fireEvent.click(download);
      await waitFor(() => expect(mockCreateObjectURL).toHaveBeenCalledOnce());
      const prepared = await (mockCreateObjectURL.mock.calls[0][0] as Blob).text();
      expect(prepared).toContain("Prepare Private release carefully before releasing.");
      expect(prepared).toContain("Local review notes");
      expect(localStorage.getItem("jfp-basket")).toBe(JSON.stringify([template.id]));
      expect(fetch).toHaveBeenCalledOnce();

      fireEvent.click(screen.getByRole("button", { name: "Back to basket" }));
      fireEvent.click(await screen.findByRole("button", { name: "MD Files" }));
      await waitFor(() => expect(mockCreateObjectURL).toHaveBeenCalledTimes(2));
      const original = await (mockCreateObjectURL.mock.calls[1][0] as Blob).text();
      expect(original).toContain(template.content);
      expect(original).not.toContain("Private release");
      expect(original).not.toContain("Local review notes");

      fireEvent.click(screen.getByRole("button", { name: "Prepare Prompts" }));
      expect(await screen.findByRole("textbox", { name: "Step 1 Project" })).toHaveValue("Private release");
      expect(screen.getByRole("textbox", { name: "Step 1 additional context" })).toHaveValue("Local review notes");
      expect(screen.getByRole("button", { name: "Download prepared Markdown" })).toBeEnabled();
      expect(Array.from({ length: localStorage.length }, (_, index) => localStorage.getItem(localStorage.key(index)!)).join("")).not.toContain("Private release");
      expect(sessionStorage.length).toBe(0);

      fireEvent.click(screen.getByRole("button", { name: "Reset filled values" }));
      expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toHaveValue("");
      expect(screen.getByRole("button", { name: "Download prepared Markdown" })).toBeDisabled();
    });

    it("discards prepared values when another tab replaces the basket selection", async () => {
      loadCatalog();
      seedBasket([template.id]);
      render(<RegistryProvider><TestWrapper>
        <BasketSidebar isOpen onClose={mockOnClose} />
      </TestWrapper></RegistryProvider>);
      const prepare = screen.getByRole("button", { name: "Prepare Prompts" });
      await waitFor(() => expect(prepare).toBeEnabled());
      fireEvent.click(prepare);
      const input = await screen.findByRole("textbox", { name: "Step 1 Project" });
      fireEvent.change(input, { target: { value: "Previous selection only" } });
      updateBasketFromAnotherTab([another.id]);
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toHaveValue(""));
      expect(screen.getByRole("button", { name: "Download prepared Markdown" })).toBeDisabled();
      expect(screen.queryByText(/Previous selection only/)).not.toBeInTheDocument();
    });

    it("resumes preparation after closing the basket and resets a changed selection while hidden", async () => {
      loadCatalog();
      seedBasket([template.id]);
      const view = render(<RegistryProvider><TestWrapper>
        <BasketSidebar isOpen onClose={mockOnClose} />
      </TestWrapper></RegistryProvider>);
      await waitFor(() => expect(screen.getByRole("button", { name: "Prepare Prompts" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Prepare Prompts" }));
      fireEvent.change(await screen.findByRole("textbox", { name: "Step 1 Project" }), { target: { value: "Resume this session" } });
      view.rerender(<RegistryProvider><TestWrapper>
        <BasketSidebar isOpen={false} onClose={mockOnClose} />
      </TestWrapper></RegistryProvider>);
      expect(screen.queryByRole("dialog", { name: "Prepare your basket" })).not.toBeInTheDocument();
      view.rerender(<RegistryProvider><TestWrapper>
        <BasketSidebar isOpen onClose={mockOnClose} />
      </TestWrapper></RegistryProvider>);
      expect(await screen.findByRole("textbox", { name: "Step 1 Project" })).toHaveValue("Resume this session");
      fireEvent.click(screen.getByRole("button", { name: "Back to basket" }));
      updateBasketFromAnotherTab([another.id]);
      fireEvent.click(await screen.findByRole("button", { name: "Prepare Prompts" }));
      expect(await screen.findByRole("textbox", { name: "Step 1 Project" })).toHaveValue("");
      expect(screen.getByRole("button", { name: "Download prepared Markdown" })).toBeDisabled();
      expect(screen.queryByText(/Resume this session/)).not.toBeInTheDocument();
    });

    it("requires the complete selection before opening preparation", () => {
      seedBasket([REAL_PROMPT_IDS[0], "unavailable-basket-prompt"]);
      render(<TestWrapper><BasketSidebar isOpen onClose={mockOnClose} /></TestWrapper>);
      expect(screen.getByRole("button", { name: "Prepare Prompts" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Create workflow" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "MD Files" })).toBeEnabled();
      expect(screen.queryByRole("dialog", { name: "Prepare your basket" })).not.toBeInTheDocument();
    });
  });

  describe("layout structure", () => {
    it("renders sidebar with fixed positioning", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const sidebar = document.querySelector("aside");
      expect(sidebar).toHaveClass("fixed", "right-0", "top-0");
    });

    it("renders with correct width", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const sidebar = document.querySelector("aside");
      expect(sidebar).toHaveClass("w-full");
    });
  });

  describe("accessibility", () => {
    it("has accessible close button", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      // The close button should exist and be clickable
      const buttons = screen.getAllByRole("button");
      expect(buttons.length).toBeGreaterThan(0);
    });

    it("backdrop is marked as aria-hidden", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const backdrop = document.querySelector('[aria-hidden="true"]');
      expect(backdrop).toBeInTheDocument();
    });

    it("sidebar has dialog role and aria-modal", () => {
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveAttribute("aria-modal", "true");
      expect(dialog).toHaveAttribute("aria-label", "Shopping basket");
    });
  });

  describe("multiple items display", () => {
    it("renders all items in list", () => {
      seedBasket(REAL_PROMPT_IDS);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText("The Idea Wizard")).toBeInTheDocument();
      expect(screen.getByText("The README Reviser")).toBeInTheDocument();
      expect(screen.getByText("The Robot-Mode Maker")).toBeInTheDocument();
    });

    it("shows correct count for all items", () => {
      seedBasket(REAL_PROMPT_IDS);
      render(
        <TestWrapper>
          <BasketSidebar isOpen={true} onClose={mockOnClose} />
        </TestWrapper>
      );

      expect(screen.getByText(/3 Items/)).toBeInTheDocument();
    });
  });
});

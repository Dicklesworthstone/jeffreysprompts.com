/**
 * Unit tests for SpotlightSearch component
 *
 * Focuses on keyboard opening and basic functionality.
 * Note: Tests involving search results are challenging due to framer-motion
 * and fake timer interactions. Complex search flows are covered by E2E tests.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpotlightSearch } from "./SpotlightSearch";
import { RegistryProvider } from "@/contexts/registry-context";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";

const mockWriteText = vi.fn().mockResolvedValue(undefined);

Object.defineProperty(navigator, "clipboard", {
  value: {
    writeText: mockWriteText,
  },
  writable: true,
  configurable: true,
});

describe("SpotlightSearch", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockWriteText.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("opens with Cmd+K and shows the dialog", async () => {
    render(<SpotlightSearch />);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /search prompts/i })).toBeInTheDocument();
    });
  });

  it("shows search input with combobox role", async () => {
    render(<SpotlightSearch />);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    await waitFor(() => {
      expect(screen.getByRole("combobox")).toBeInTheDocument();
    });
  });

  it("shows category filter pills", async () => {
    render(<SpotlightSearch />);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    // Check for category pills
    expect(screen.getByRole("button", { name: /show all categories/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /filter by ideation/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /filter by documentation/i })).toBeInTheDocument();
  });

  it("closes with Escape key", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<SpotlightSearch />);

    // Open dialog
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    // Press Escape
    const input = screen.getByRole("combobox");
    await user.type(input, "{Escape}");

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("has semantic mode toggle button", async () => {
    render(<SpotlightSearch />);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    // Check for semantic toggle
    expect(screen.getByRole("button", { name: /toggle semantic search/i })).toBeInTheDocument();
  });
});

const catalogTemplate: Prompt = {
  ...prompts[0],
  id: "freshcopy-template",
  title: "Freshcopy template",
  featured: true,
  content: "New catalog instructions: inspect {{PROJECT}} in {{MODE}} mode.",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "MODE", label: "Mode", type: "select", options: ["quick", "deep"], default: "deep" },
  ],
};

async function openCatalogSearch(
  prompt: Prompt,
  props: { onSelect?: (id: string) => void; copyOnSelect?: boolean } = {}
) {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({
      schemaVersion: 1,
      version: "2.0.0",
      generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [prompt],
      meta: { promptCount: 1 },
    }))
    .mockRejectedValue(new DOMException("Offline ancillary request", "AbortError")));
  const user = userEvent.setup();
  render(
    <RegistryProvider>
      <button onClick={() => window.dispatchEvent(new Event("jfp:open-spotlight"))}>
        Open prompt search
      </button>
      <SpotlightSearch {...props} />
    </RegistryProvider>
  );
  const trigger = screen.getByRole("button", { name: "Open prompt search" });
  await user.click(trigger);
  await screen.findByRole("button", { name: `Copy "${prompt.title}" to clipboard` });
  return { user, trigger };
}

describe("Spotlight template copying from the live catalog", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("copies valid saved values and defaults from a newly fetched prompt", async () => {
    const { user } = await openCatalogSearch(catalogTemplate);
    localStorage.setItem(`jfp-vars-${catalogTemplate.id}`, JSON.stringify({ PROJECT: "Acme" }));
    await user.click(screen.getByRole("button", { name: `Copy "${catalogTemplate.title}" to clipboard` }));
    expect(await navigator.clipboard.readText()).toBe("New catalog instructions: inspect Acme in deep mode.");
    expect(screen.queryByRole("dialog", { name: catalogTemplate.title })).not.toBeInTheDocument();
  });

  it("hands invalid saved selections to the caller without copying or creating a second dialog", async () => {
    const onSelect = vi.fn();
    const { user } = await openCatalogSearch(catalogTemplate, { onSelect });
    localStorage.setItem(`jfp-vars-${catalogTemplate.id}`, JSON.stringify({ PROJECT: "Acme", MODE: "removed-option" }));
    await navigator.clipboard.writeText("Keep previous clipboard");
    await user.click(screen.getByRole("button", { name: `Copy "${catalogTemplate.title}" to clipboard` }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(catalogTemplate.id);
    expect(await navigator.clipboard.readText()).toBe("Keep previous clipboard");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens the full editor for incomplete values and restores the original search trigger", async () => {
    const { user, trigger } = await openCatalogSearch(catalogTemplate);
    await navigator.clipboard.writeText("Keep previous clipboard");
    await user.click(screen.getByRole("button", { name: `Copy "${catalogTemplate.title}" to clipboard` }));
    const dialog = await screen.findByRole("dialog", { name: catalogTemplate.title });
    expect(screen.queryByRole("dialog", { name: "Search prompts" })).not.toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe("Keep previous clipboard");
    fireEvent.change(within(dialog).getByLabelText(/Project/), { target: { value: "Filled project" } });
    await user.click(within(dialog).getByRole("button", { name: "Copy Final Prompt" }));
    expect(await navigator.clipboard.readText()).toBe("New catalog instructions: inspect Filled project in deep mode.");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("uses the same preparation handoff for keyboard search results", async () => {
    const onSelect = vi.fn();
    const { user } = await openCatalogSearch(catalogTemplate, { onSelect });
    const input = screen.getByRole("combobox");
    await user.type(input, "freshcopy");
    await screen.findByRole("option", { name: /Freshcopy template/ });
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(catalogTemplate.id);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("preserves navigation-only selection without copying or opening the fallback editor", async () => {
    const onSelect = vi.fn();
    const { user } = await openCatalogSearch(catalogTemplate, { onSelect, copyOnSelect: false });
    await navigator.clipboard.writeText("Navigation only");
    await user.click(screen.getByRole("button", { name: `Copy "${catalogTemplate.title}" to clipboard` }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(catalogTemplate.id);
    expect(await navigator.clipboard.readText()).toBe("Navigation only");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

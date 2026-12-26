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
import { bundles, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { workflows, type Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { saveWorkflow, removeSavedWorkflow, SAVED_WORKFLOW_PREFIX } from "@/lib/workflow-library";
import { trackHistoryView } from "@/lib/history/client";
import { SAVED_WORKFLOW_LINK_EVENT } from "@/lib/workflow-handoff";
import { savePersonalPrompt, removeSavedPersonalPrompt, PERSONAL_PROMPT_PREFIX } from "@/lib/personal-prompt-library";
import { PERSONAL_PROMPT_LINK_EVENT, personalPromptHref } from "@/lib/personal-prompt-link";

vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));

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

  it("starts open for someone who asked for search before it had loaded", () => {
    render(<SpotlightSearch openOnLoad />);
    expect(screen.getByRole("dialog", { name: /search prompts/i })).toBeInTheDocument();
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

  it("offers no semantic switch, since no model runs in the browser", async () => {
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

    expect(screen.queryByRole("button", { name: /semantic/i })).not.toBeInTheDocument();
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
  props: { onSelect?: (id: string) => void; copyOnSelect?: boolean } = {},
  collections: { bundles?: Bundle[]; workflows?: Workflow[] } = {}
) {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({
      schemaVersion: 1,
      version: "2.0.0",
      generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: [prompt],
      ...collections,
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
    // The editor is a separate download, so allow for a slow machine.
    const dialog = await screen.findByRole("dialog", { name: catalogTemplate.title }, { timeout: 10000 });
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

describe("Spotlight catalog destinations", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("keeps same-ID prompts, bundles, and workflows distinct after a live catalog refresh", async () => {
    const id = "cosmosweave";
    const prompt = { ...catalogTemplate, id, title: "Cosmosweave prompt", category: "debugging" as const };
    await openCatalogSearch(prompt, {}, {
      bundles: [{ ...bundles[0], id, title: "Cosmosweave bundle", promptIds: [id] }],
      workflows: [{ ...workflows[0], id, title: "Cosmosweave workflow", steps: [{ id: "one", promptId: id, note: "Inspect output" }] }],
    });
    const search = screen.getByRole("combobox");
    fireEvent.change(search, { target: { value: id } });
    const bundle = await screen.findByRole("option", { name: /Cosmosweave bundle/i });
    const workflow = screen.getByRole("option", { name: /Cosmosweave workflow/i });
    const curated = screen.getByRole("option", { name: /Cosmosweave prompt/i });
    expect(bundle).toHaveAttribute("href", "/bundles/cosmosweave");
    expect(workflow).toHaveAttribute("href", "/workflows/cosmosweave");
    expect(curated.tagName).toBe("BUTTON");
    expect(new Set([curated.id, bundle.id, workflow.id]).size).toBe(3);
    const options = screen.getAllByRole("option");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search).toHaveAttribute("aria-activedescendant", options[1].id);
    fireEvent.click(screen.getByRole("button", { name: "Filter by debugging" }));
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: "Filter by ideation" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /Cosmosweave/ })).not.toBeInTheDocument());
  });

  it("opens a community result by keyboard without copying its content", async () => {
    const { user } = await openCatalogSearch(catalogTemplate);
    await navigator.clipboard.writeText("Existing clipboard");
    const search = screen.getByRole("combobox");
    fireEvent.change(search, { target: { value: "Ultimate Code Review Assistant" } });
    const match = await screen.findByRole("option", { name: /Ultimate Code Review Assistant/ });
    expect(match).toHaveAttribute("href", "/swap-meet/comm-1");
    expect(search).toHaveAttribute("aria-activedescendant", match.id);
    const click = vi.fn((event: Event) => event.preventDefault());
    match.addEventListener("click", click);
    await user.keyboard("{Enter}");
    expect(click).toHaveBeenCalledOnce();
    expect(await navigator.clipboard.readText()).toBe("Existing clipboard");
    await waitFor(() => expect(JSON.parse(localStorage.getItem("jfp-recent-searches") ?? "[]"))
      .toContain("Ultimate Code Review Assistant"));
  });

  it("finds saved workflow copies by their handoff notes and keeps their identities distinct", async () => {
    const definition = {
      ...workflows[0], id: "personal-review", title: "My release review",
      steps: [{ id: "one", promptId: catalogTemplate.id, note: "Check the quasarlatch handoff." }],
    };
    const first = await saveWorkflow(definition);
    const second = await saveWorkflow({ ...definition, title: "Second review" });
    const { user } = await openCatalogSearch(catalogTemplate);
    await navigator.clipboard.writeText("Keep clipboard contents");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "quasarlatch" } });
    await screen.findByRole("option", { name: /My release review/ });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options.map(item => item.getAttribute("href")).sort()).toEqual(
      [first, second].map(entry => `/workflows#saved=${entry.id}`).sort()
    );
    expect(new Set(options.map(item => item.id)).size).toBe(2);
    expect(options.every(item => item.textContent?.includes("Saved workflow"))).toBe(true);

    const selected = document.getElementById(screen.getByRole("combobox").getAttribute("aria-activedescendant")!)!;
    const click = vi.fn((event: Event) => event.preventDefault());
    selected.addEventListener("click", click);
    vi.mocked(trackHistoryView).mockClear();
    await user.keyboard("{Enter}");
    expect(click).toHaveBeenCalledOnce();
    expect(await navigator.clipboard.readText()).toBe("Keep clipboard contents");
    expect(trackHistoryView).not.toHaveBeenCalled();
    await waitFor(() => expect(JSON.parse(localStorage.getItem("jfp-recent-searches") ?? "[]"))
      .toContain("quasarlatch"));
  });

  it("refreshes saved workflow results after edits in another tab and removal without reopening search", async () => {
    const entry = await saveWorkflow({
      ...workflows[0], id: "local-observatory", title: "Observatory review",
      steps: [{ id: "one", promptId: catalogTemplate.id, note: "Plan the launch." }],
    });
    await openCatalogSearch(catalogTemplate);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "observatory" } });
    await screen.findByRole("option", { name: /Observatory review/ });
    const revised = { ...entry, revision: crypto.randomUUID(), workflow: { ...entry.workflow, title: "Observatory launch" } };
    act(() => {
      localStorage.setItem(SAVED_WORKFLOW_PREFIX + entry.id, JSON.stringify(revised));
      window.dispatchEvent(new StorageEvent("storage", { key: SAVED_WORKFLOW_PREFIX + entry.id }));
    });
    await screen.findByRole("option", { name: /Observatory launch/ });
    expect(screen.queryByRole("option", { name: /Observatory review/ })).not.toBeInTheDocument();
    await act(() => removeSavedWorkflow({ id: entry.id, revision: revised.revision }));
    await screen.findByText(/No results for/);
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("reopens a saved result with the same URL while preserving modified-click navigation", async () => {
    const entry = await saveWorkflow({
      ...workflows[0], title: "Orbitglass review",
      steps: [{ id: "one", promptId: catalogTemplate.id, note: "Review the launch." }],
    });
    window.history.replaceState(null, "", `/workflows#saved=${entry.id}`);
    const { user, trigger } = await openCatalogSearch(catalogTemplate);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "orbitglass" } });
    const reopen = vi.fn();
    window.addEventListener(SAVED_WORKFLOW_LINK_EVENT, reopen);
    try {
      const modified = await screen.findByRole("option", { name: /Orbitglass review/ });
      modified.addEventListener("click", event => event.preventDefault());
      fireEvent.click(modified, { button: 0, ctrlKey: true });
      expect(reopen).not.toHaveBeenCalled();
      await user.click(trigger);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "orbitglass" } });
      const option = await screen.findByRole("option", { name: /Orbitglass review/ });
      option.addEventListener("click", event => event.preventDefault());
      fireEvent.click(option, { button: 0 });
      expect(reopen).toHaveBeenCalledOnce();
      expect(option).toHaveAttribute("href", `/workflows#saved=${entry.id}`);
    } finally {
      window.removeEventListener(SAVED_WORKFLOW_LINK_EVENT, reopen);
    }
  });

  it("keeps prompt-only selection callbacks scoped to the current prompt catalog", async () => {
    await saveWorkflow({
      ...workflows[0], title: "Qzownedonly review",
      steps: [{ id: "one", promptId: catalogTemplate.id, note: "A personal workflow" }],
    });
    await savePersonalPrompt({ ...catalogTemplate, title: "Qzownedonly review" });
    await openCatalogSearch(catalogTemplate, { onSelect: vi.fn() });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "qzownedonly" } });
    await screen.findByText(/No results for/);
    await waitFor(() => expect(screen.queryByRole("option")).not.toBeInTheDocument());
  });

  it("opens independent personal copies by keyboard without copying or publishing their search query", async () => {
    const definition = { ...catalogTemplate, title: "Private review", content: "Inspect the qzvaultneedle records in {{PROJECT}}." };
    const first = await savePersonalPrompt(definition);
    const second = await savePersonalPrompt({ ...definition, title: "Second private review" });
    const { user } = await openCatalogSearch(catalogTemplate);
    await navigator.clipboard.writeText("Existing clipboard");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "qzvaultneedle" } });
    await screen.findByRole("option", { name: /Second private review/ });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options.map(option => option.getAttribute("href")).sort()).toEqual(
      [first, second].map(entry => personalPromptHref(entry.id)).sort());
    expect(new Set(options.map(option => option.id)).size).toBe(2);
    expect(options.every(option => option.textContent?.includes("Personal prompt"))).toBe(true);
    const selected = document.getElementById(screen.getByRole("combobox").getAttribute("aria-activedescendant")!)!;
    const click = vi.fn((event: Event) => event.preventDefault());
    selected.addEventListener("click", click);
    vi.mocked(trackHistoryView).mockClear();
    await user.keyboard("{Enter}");
    expect(click).toHaveBeenCalledOnce();
    expect(await navigator.clipboard.readText()).toBe("Existing clipboard");
    expect(trackHistoryView).not.toHaveBeenCalled();
    await waitFor(() => expect(JSON.parse(localStorage.getItem("jfp-recent-searches") ?? "[]"))
      .toContain("qzvaultneedle"));
  });

  it("updates personal results after another tab edits or removes the selected record", async () => {
    const entry = await savePersonalPrompt({ ...catalogTemplate, title: "Stellarledger review" });
    await openCatalogSearch(catalogTemplate);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "stellarledger" } });
    await screen.findByRole("option", { name: /Stellarledger review/ });
    const revised = { ...entry, revision: crypto.randomUUID(), prompt: { ...entry.prompt, title: "Stellarledger launch" } };
    act(() => {
      localStorage.setItem(PERSONAL_PROMPT_PREFIX + entry.id, JSON.stringify(revised));
      window.dispatchEvent(new StorageEvent("storage", { key: PERSONAL_PROMPT_PREFIX + entry.id }));
    });
    await screen.findByRole("option", { name: /Stellarledger launch/ });
    expect(screen.queryByRole("option", { name: /Stellarledger review/ })).not.toBeInTheDocument();
    await act(() => removeSavedPersonalPrompt({ id: entry.id, revision: revised.revision }));
    await screen.findByText(/No results for/);
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("reopens the same personal URL explicitly and preserves modified-click navigation", async () => {
    const entry = await savePersonalPrompt({ ...catalogTemplate, title: "Indigovault review" });
    window.history.replaceState(null, "", personalPromptHref(entry.id));
    const { user, trigger } = await openCatalogSearch(catalogTemplate);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "indigovault" } });
    const reopen = vi.fn();
    window.addEventListener(PERSONAL_PROMPT_LINK_EVENT, reopen);
    try {
      const modified = await screen.findByRole("option", { name: /Indigovault review/ });
      modified.addEventListener("click", event => event.preventDefault());
      fireEvent.click(modified, { button: 0, ctrlKey: true });
      expect(reopen).not.toHaveBeenCalled();
      await user.click(trigger);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "indigovault" } });
      const option = await screen.findByRole("option", { name: /Indigovault review/ });
      option.addEventListener("click", event => event.preventDefault());
      fireEvent.click(option, { button: 0 });
      expect(reopen).toHaveBeenCalledOnce();
      expect(option).toHaveAttribute("href", personalPromptHref(entry.id));
    } finally {
      window.removeEventListener(PERSONAL_PROMPT_LINK_EVENT, reopen);
    }
  });
});

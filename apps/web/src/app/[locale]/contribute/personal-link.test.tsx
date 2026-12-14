import { renderToString } from "react-dom/server";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { ToastProvider } from "@/components/ui/toast";
import { CONTRIBUTION_DRAFT_KEY, contributionDraftFromPrompt } from "@/lib/contribution-draft";
import * as personalLibrary from "@/lib/personal-prompt-library";
import { PERSONAL_PROMPT_PREFIX } from "@/lib/personal-prompt-record";
import {
  PERSONAL_PROMPT_LINK_EVENT, personalPromptHref, readPersonalPromptLink,
} from "@/lib/personal-prompt-link";
import { getCommunityPrompt } from "@/lib/swap-meet/data";
import ContributePage from "./page";

const navigation = vi.hoisted(() => ({ query: "", pathname: "/contribute" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.query),
  usePathname: () => navigation.pathname,
}));

const originalLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");
const confirm = vi.fn();
const recordId = "11111111-1111-4111-8111-111111111111";
const template: Prompt = {
  id: "idea-wizard",
  title: "Personal release notebook",
  description: "Reusable private instructions for reviewing a release.",
  category: "testing",
  tags: ["personal", "release"],
  author: "Notebook author",
  version: "2.3.4",
  created: "2026-01-02",
  content: "Review {{PROJECT}} carefully before releasing the project.",
  variables: [{ name: "PROJECT", label: "Project", type: "file", required: false, default: "" }],
  whenToUse: ["Before a release"],
  tips: ["Preserve the original evidence."],
  examples: ["Review a maintenance release."],
};
const otherTemplate: Prompt = {
  ...template, title: "Second personal copy",
  content: "Plan {{PROJECT}} with a second independent reviewer.",
};

beforeEach(() => {
  localStorage.clear();
  navigation.query = "";
  navigation.pathname = "/contribute";
  window.history.replaceState(null, "", "/contribute");
  confirm.mockReset().mockReturnValue(true);
  vi.stubGlobal("confirm", confirm);
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: undefined });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, "", "/contribute");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalLocks) Object.defineProperty(window.navigator, "locks", originalLocks);
  else Reflect.deleteProperty(window.navigator, "locks");
});

function setHash(hash: string, event?: "hashchange" | "popstate" | typeof PERSONAL_PROMPT_LINK_EVENT) {
  act(() => {
    window.history.replaceState(null, "", navigation.pathname + hash);
    if (event) window.dispatchEvent(new Event(event));
  });
}

function openLink(id: string, event?: "hashchange" | "popstate" | typeof PERSONAL_PROMPT_LINK_EVENT) {
  setHash("#personal=" + id, event);
}

function editor() {
  return render(<ContributePage />, { wrapper: ToastProvider });
}

function definition() {
  return JSON.parse(screen.getByLabelText("Prompt definition").textContent!);
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("personal prompt links", () => {
  it("encodes only the saved record identity and parses the same identity", () => {
    expect(personalPromptHref(recordId)).toBe("/contribute#personal=" + recordId);
    expect(readPersonalPromptLink("#personal=" + recordId)).toBe(recordId);
    expect(readPersonalPromptLink("#personal=" + recordId.replaceAll("-", "%2D"))).toBe(recordId);
    for (const hash of ["", "#my-prompts", "#prompt-content", "#saved=" + recordId]) {
      expect(readPersonalPromptLink(hash)).toBeNull();
    }
  });

  it.each(["#personal", "#personal=", "#personal=idea-wizard", "#personal=%E0%A4%A"])(
    "rejects the malformed record link %s",
    (hash) => expect(() => readPersonalPromptLink(hash)).toThrow(/personal prompt link/i),
  );

  it("opens the selected saved copy without substituting a public prompt or another personal copy", async () => {
    await personalLibrary.savePersonalPrompt(template);
    const selected = await personalLibrary.savePersonalPrompt(otherTemplate);
    openLink(selected.id);
    const fetch = vi.spyOn(globalThis, "fetch");
    editor();

    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(otherTemplate.title));
    expect(definition()).toEqual(otherTemplate);
    expect(confirm).not.toHaveBeenCalled();
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(JSON.parse(localStorage.getItem(CONTRIBUTION_DRAFT_KEY)!)).toMatchObject({
      personalReference: { id: selected.id, revision: selected.revision },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("waits until the local library is ready before resolving an initial link", async () => {
    const selected = await personalLibrary.savePersonalPrompt(template);
    openLink(selected.id);
    const realHook = personalLibrary.usePersonalPromptLibrary;
    let ready = false;
    vi.spyOn(personalLibrary, "usePersonalPromptLibrary").mockImplementation(() => ({
      ...realHook(), ready,
    }));
    const lookup = vi.spyOn(personalLibrary, "getSavedPersonalPrompt");
    const view = editor();

    expect(screen.getByLabelText("Title")).toHaveValue("");
    expect(lookup).not.toHaveBeenCalled();
    ready = true;
    view.rerender(<ContributePage />);
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    expect(lookup).toHaveBeenCalledWith(selected.id);
  });

  it("hydrates an existing draft before asking whether to replace it", async () => {
    const selected = await personalLibrary.savePersonalPrompt(template);
    const unfinished = { ...otherTemplate, title: "Persisted unfinished draft" };
    localStorage.setItem(CONTRIBUTION_DRAFT_KEY, JSON.stringify(contributionDraftFromPrompt(unfinished)));
    openLink(selected.id);
    confirm.mockReturnValue(false);
    const container = document.createElement("div");
    container.innerHTML = renderToString(<ToastProvider><ContributePage /></ToastProvider>);
    document.body.appendChild(container);
    render(<ToastProvider><ContributePage /></ToastProvider>, { container, hydrate: true });

    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Title")).toHaveValue(unfinished.title);
    expect(definition()).toEqual(unfinished);
  });

  it("handles hash navigation and back navigation while keeping ongoing edits on ordinary rerenders", async () => {
    const first = await personalLibrary.savePersonalPrompt(template);
    const second = await personalLibrary.savePersonalPrompt(otherTemplate);
    const view = editor();
    openLink(first.id, "hashchange");
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    change("Title", "Typing after opening a link");
    view.rerender(<ContributePage />);
    expect(screen.getByLabelText("Title")).toHaveValue("Typing after opening a link");
    expect(confirm).not.toHaveBeenCalled();

    openLink(second.id, "hashchange");
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(otherTemplate.title));
    openLink(first.id, "popstate");
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("reopens the latest stored revision on a same-URL selection even when the visible library snapshot is stale", async () => {
    const selected = await personalLibrary.savePersonalPrompt(template);
    openLink(selected.id);
    editor();
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    const latest = {
      ...selected,
      revision: "22222222-2222-4222-8222-222222222222",
      updatedAt: "2026-12-14T12:00:00.000Z",
      prompt: { ...template, title: "Changed in another tab" },
    };
    // Intentionally omit a storage event: list snapshots can lag behind the record.
    localStorage.setItem(PERSONAL_PROMPT_PREFIX + selected.id, JSON.stringify(latest));
    act(() => window.dispatchEvent(new Event(PERSONAL_PROMPT_LINK_EVENT)));

    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(latest.prompt.title));
    expect(definition()).toEqual(latest.prompt);
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(JSON.parse(localStorage.getItem(CONTRIBUTION_DRAFT_KEY)!)).toMatchObject({
      personalReference: { id: selected.id, revision: latest.revision },
    });
  });

  it("keeps the current draft and prepared values on cancellation, then clears them after an accepted same-link retry", async () => {
    const first = await personalLibrary.savePersonalPrompt(template);
    const second = await personalLibrary.savePersonalPrompt(otherTemplate);
    openLink(first.id);
    editor();
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    change("Title", "Unfinished authoring");
    change("Preview Project", "PRIVATE_PREPARED_VALUE");
    change("Preview additional context", "PRIVATE_CONTEXT");
    confirm.mockReturnValue(false);
    openLink(second.id, "hashchange");

    expect(screen.getByLabelText("Title")).toHaveValue("Unfinished authoring");
    expect(screen.getByLabelText("Preview Project")).toHaveValue("PRIVATE_PREPARED_VALUE");
    expect(screen.getByLabelText("Preview additional context")).toHaveValue("PRIVATE_CONTEXT");
    expect(confirm).toHaveBeenCalledOnce();
    confirm.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event(PERSONAL_PROMPT_LINK_EVENT)));
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(otherTemplate.title));
    expect(screen.getByLabelText("Preview Project")).toHaveValue("");
    expect(screen.getByLabelText("Preview additional context")).toHaveValue("");
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(localStorage.getItem(CONTRIBUTION_DRAFT_KEY)).not.toContain("PRIVATE_");
    expect(personalLibrary.getSavedPersonalPrompt(first.id).prompt).toEqual(template);
    expect(personalLibrary.getSavedPersonalPrompt(second.id).prompt).toEqual(otherTemplate);
  });

  it("discards pending preview and definition file reads when another linked template opens", async () => {
    const first = await personalLibrary.savePersonalPrompt(template);
    const second = await personalLibrary.savePersonalPrompt(otherTemplate);
    openLink(first.id);
    editor();
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    const previewFile = new File(["PRIVATE_STALE_FILE"], "project.txt", { type: "text/plain" });
    const definitionFile = new File(["pending"], "old-prompt.json");
    let finishPreview!: (value: ArrayBuffer) => void;
    let finishDefinition!: (value: ArrayBuffer) => void;
    vi.spyOn(previewFile, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finishPreview = resolve; }));
    vi.spyOn(definitionFile, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finishDefinition = resolve; }));
    fireEvent.change(document.getElementById("preview-PROJECT-file")!, { target: { files: [previewFile] } });
    fireEvent.change(screen.getByLabelText("Import prompt JSON"), { target: { files: [definitionFile] } });
    openLink(second.id, "hashchange");
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(otherTemplate.title));
    await act(async () => {
      finishPreview(new TextEncoder().encode("PRIVATE_STALE_FILE").buffer);
      finishDefinition(new TextEncoder().encode(JSON.stringify({ ...template, title: "Stale file import" })).buffer);
    });

    expect(definition()).toEqual(otherTemplate);
    expect(screen.getByLabelText("Preview Project")).toHaveValue("");
    expect(screen.getByLabelText("Preview additional context")).toHaveValue("");
    expect(screen.queryByText("Reading file…")).toBeNull();
    expect(screen.queryByText("Reading prompt JSON…")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("Prepared Markdown preview")).not.toHaveTextContent("PRIVATE_STALE_FILE"));
  });

  it.each(["missing", "corrupt"])("preserves the editor for a %s record and opens the restored record through Retry", async (failure) => {
    const selected = await personalLibrary.savePersonalPrompt(template);
    const unfinished = { ...otherTemplate, title: "Keep my unfinished draft" };
    localStorage.setItem(CONTRIBUTION_DRAFT_KEY, JSON.stringify(contributionDraftFromPrompt(unfinished)));
    const key = PERSONAL_PROMPT_PREFIX + selected.id;
    if (failure === "missing") localStorage.removeItem(key);
    else localStorage.setItem(key, "{ damaged record");
    openLink(selected.id);
    editor();

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(retry.closest('[role="alert"]')).toHaveTextContent(/linked personal prompt could not be opened/i);
    expect(screen.getByLabelText("Title")).toHaveValue(unfinished.title);
    expect(confirm).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(failure === "missing" ? null : "{ damaged record");
    localStorage.setItem(key, JSON.stringify(selected));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
    expect(definition()).toEqual(template);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it.each(["#personal=idea-wizard", "#personal=%E0%A4%A", "#personal="])(
    "reports %s without using public IDs, and retries the current corrected link",
    async (hash) => {
      const selected = await personalLibrary.savePersonalPrompt(template);
      const unfinished = { ...otherTemplate, title: "Keep this current editor" };
      localStorage.setItem(CONTRIBUTION_DRAFT_KEY, JSON.stringify(contributionDraftFromPrompt(unfinished)));
      setHash(hash);
      const fetch = vi.spyOn(globalThis, "fetch");
      editor();

      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(screen.getByLabelText("Title")).toHaveValue(unfinished.title);
      expect(confirm).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      openLink(selected.id);
      fireEvent.click(retry);
      await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue(template.title));
      expect(definition()).toEqual(template);
    },
  );

  it("clears a link error on unrelated hash navigation without replacing the editor", async () => {
    setHash("#personal=invalid");
    editor();
    await screen.findByRole("button", { name: "Retry" });
    change("Title", "Still working");
    setHash("#my-prompts", "hashchange");

    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByLabelText("Title")).toHaveValue("Still working");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("never overrides a community fork when personal hashes or same-URL events are present", async () => {
    const selected = await personalLibrary.savePersonalPrompt(template);
    const source = getCommunityPrompt("comm-1")!;
    navigation.query = "fork=" + source.id;
    openLink(selected.id);
    const lookup = vi.spyOn(personalLibrary, "getSavedPersonalPrompt");
    editor();
    expect(screen.getByLabelText("Title")).toHaveValue(source.title);
    change("Title", "My unfinished community fork");
    act(() => window.dispatchEvent(new Event(PERSONAL_PROMPT_LINK_EVENT)));
    openLink(selected.id, "popstate");
    setHash("#personal=invalid", "hashchange");

    expect(screen.getByLabelText("Title")).toHaveValue("My unfinished community fork");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });
});


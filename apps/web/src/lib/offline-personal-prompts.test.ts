// @vitest-environment node
import { readFileSync } from "node:fs";
import { Window, type HTMLAnchorElement, type HTMLButtonElement, type HTMLElement, type HTMLInputElement } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { mountOfflinePromptEditor, offlinePersonalPromptJson } from "./offline-prompt-editor";
import { PERSONAL_PROMPT_PREFIX, parsePersonalPromptJson, readSavedPersonalPromptRecords } from "./personal-prompt-record";

const html = readFileSync(new URL("../../public/offline.html", import.meta.url), "utf8");
const definition: Prompt = {
  id: "idea-wizard", title: "My release review", description: "A private reusable release checklist.",
  category: "debugging", tags: ["release", "personal"], author: "Local author", version: "2.3.4",
  created: "2026-12-14", content: "  Review {{PROJECT}} in {{MODE}}.\r\nRead {{PATCH}}.\nRepeat {{PROJECT}}.\n ",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "MODE", label: "Mode", type: "select", options: ["brief", " detailed "], default: " detailed " },
    { name: "PATCH", label: "Patch", type: "file" },
  ],
  whenToUse: ["Before a release"], tips: ["Preserve authored whitespace."],
};
const entryId = "10000000-0000-4000-8000-000000000001";
const secondId = "10000000-0000-4000-8000-000000000002";
const revision = "20000000-0000-4000-8000-000000000001";
const entryKey = PERSONAL_PROMPT_PREFIX + entryId;
const secondKey = PERSONAL_PROMPT_PREFIX + secondId;
const sourceUrl = "https://jeffreysprompts.com/contribute";
const saved = (prompt = definition, id = entryId, nextRevision = revision) => ({
  schemaVersion: 1, id, revision: nextRevision,
  createdAt: "2026-12-14T00:00:00.000Z", updatedAt: "2026-12-14T01:00:00.000Z", prompt,
});
const windows: Window[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const window of windows.splice(0)) await window.happyDOM.close();
});

async function openReader(options: {
  path?: string; records?: Record<string, string>; registry?: Response | Promise<Response>;
  beforeStart?: (window: Window) => void; helper?: boolean;
} = {}) {
  const window = new Window({ url: "https://jeffreysprompts.com" + (options.path ?? "/fr/contribute#personal=" + entryId) });
  windows.push(window);
  for (const [key, value] of Object.entries(options.records ?? { [entryKey]: JSON.stringify(saved()) })) {
    window.localStorage.setItem(key, value);
  }
  const storedEntries = () => Array.from({ length: window.localStorage.length }, (_, index) => {
    const key = window.localStorage.key(index)!;
    return [key, window.localStorage.getItem(key)];
  });
  const before = storedEntries();
  const { document } = window;
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)!;
  document.write(html.replace(inline[0], ""));
  if (options.helper !== false) Object.assign(window, {
    mountOfflinePromptEditor, offlinePersonalPromptJson, readSavedPersonalPromptRecords, PERSONAL_PROMPT_PREFIX,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue(options.registry ?? new Response("", { status: 503 }));
  const blobs = new Map<string, Blob>();
  const downloads: Array<{ name: string; blob: Blob }> = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = "blob:personal-" + blobs.size;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(window.HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    const blob = blobs.get(this.href);
    if (blob) downloads.push({ name: this.download, blob });
  });
  options.beforeStart?.(window);
  new Function("window", "document", "location", "navigator", "fetch", inline[1])(
    window, document, window.location, { clipboard: { writeText } }, fetch,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const get = (id: string) => document.getElementById(id) as HTMLElement;
  const button = (id: string) => get(id) as HTMLButtonElement;
  const go = (hash: string) => {
    window.location.hash = hash;
    window.dispatchEvent(new window.Event("hashchange"));
  };
  const control = (label: string) => {
    const caption = [...document.querySelectorAll("label")].find((node) => node.textContent === label);
    if (!caption) throw new Error("Missing field: " + label);
    return document.getElementById(caption.htmlFor) as HTMLInputElement;
  };
  const edit = (label: string, value: string) => {
    const input = control(label);
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  const change = (key: string | null) => window.dispatchEvent(new window.StorageEvent("storage", key === null ? {} : { key }));
  return { window, document, get, button, go, control, edit, change, downloads, writeText, fetch,
    unchangedStorage: () => expect(storedEntries()).toEqual(before) };
}

it("opens and searches My prompts without a registry, keeping same-ID copies separate", async () => {
  const second = { ...definition, title: "Second release checklist", content: "Other saved instructions" };
  const page = await openReader({ path: "/de/contribute/", records: {
    [entryKey]: JSON.stringify(saved()), [secondKey]: JSON.stringify(saved(second, secondId)),
  } });
  expect(page.get("search-label").textContent).toBe("Search My prompts");
  expect(page.document.querySelectorAll("#results li")).toHaveLength(2);
  expect([...page.document.querySelectorAll("#results a")].map((node) => node.getAttribute("href")))
    .toEqual(["#personal=" + entryId, "#personal=" + secondId]);
  const search = page.get("search") as HTMLInputElement;
  search.value = "local debugging patch";
  search.dispatchEvent(new page.window.Event("input"));
  expect(page.document.querySelectorAll("#results li")).toHaveLength(1);
  expect(page.document.querySelector("#results a")!.getAttribute("href")).toBe("#personal=" + entryId);
  page.go("#personal=" + secondId);
  expect(page.get("prompt-title").textContent).toBe(second.title);
  expect(page.get("content").textContent).toBe(second.content);
  page.button("copy").click();
  expect(page.writeText).toHaveBeenCalledWith(second.content);
  page.go("#personal=" + entryId);
  expect(page.get("content").textContent).toBe(definition.content);
  page.go("#my-prompts");
  expect(page.get("personal-help").hidden).toBe(false);
  page.unchangedStorage();
  expect(page.fetch).toHaveBeenCalledTimes(1);
  expect(page.fetch).toHaveBeenCalledWith("/registry.json");
});

it("prepares and exports the exact personal template with local attribution and input-free editable JSON", async () => {
  const page = await openReader();
  expect(page.get("content").textContent).toBe(definition.content);
  expect(page.get("prompt-author").textContent).toBe("By Local author · Version 2.3.4");
  expect(page.get("prompt-source").getAttribute("href")).toBe(sourceUrl + "#personal=" + entryId);
  expect(page.button("basket-action").hidden).toBe(true);
  expect(page.button("community-action").hidden).toBe(true);
  page.button("copy").click();
  expect(page.writeText).toHaveBeenLastCalledWith(definition.content);
  page.button("prepare").click();
  expect(page.control("Mode").value).toBe(" detailed ");
  expect(page.button("copy").disabled).toBe(true);
  expect(page.button("download-md").disabled).toBe(true);
  page.edit("Project (required)", "private $& {{MODE}}");
  page.edit("Patch", "  <patch>\r\nsecond line\r\n");
  page.edit("Additional context", "  Personal context {{PROJECT}} <context>  ");
  page.button("copy").click();
  const prepared = page.writeText.mock.lastCall![0] as string;
  expect(prepared).toContain("  Review private $& {{MODE}} in  detailed .\r\n");
  expect(prepared).toContain("  <patch>\r\nsecond line\r\n");
  expect(prepared).toContain("  Personal context {{PROJECT}} <context>  ");
  expect(page.document.querySelector("#content patch")).toBeNull();
  page.button("download-md").click();
  page.button("download-skill").click();
  page.button("download-json").click();
  expect(page.downloads.map((file) => file.name)).toEqual(["idea-wizard.md", "idea-wizard.SKILL.md", "idea-wizard.prompt.json"]);
  for (const file of page.downloads.slice(0, 2)) {
    const text = await file.blob.text();
    expect(text).toContain(prepared);
    expect(text).toContain("Local author");
    expect(text).toContain(definition.version);
    expect(text).toContain(sourceUrl);
    expect(text).not.toContain("/prompts/idea-wizard");
  }
  const editable = await page.downloads[2].blob.text();
  expect(parsePersonalPromptJson(editable)).toEqual(definition);
  expect(editable).not.toContain("private $&");
  expect(editable).not.toContain("Personal context");
  expect(page.window.sessionStorage.length).toBe(0);
  page.unchangedStorage();
  page.button("reset-inputs").click();
  expect(page.control("Project (required)").value).toBe("");
  expect(page.control("Patch").value).toBe("");
  expect(page.control("Additional context").value).toBe("");
  expect(page.button("copy").disabled).toBe(true);
});

it("never substitutes a public prompt for a personal selection or resets it during public catalog refresh", async () => {
  let finish!: (response: Response) => void;
  const registry = new Promise<Response>((resolve) => { finish = resolve; });
  const page = await openReader({ registry });
  page.button("prepare").click();
  page.edit("Project (required)", "keep private preparation");
  finish(Response.json({ prompts: [{ ...definition, title: "Public prompt", content: "Public instructions", variables: [] }] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(page.control("Project (required)").value).toBe("keep private preparation");
  expect(page.get("prompt-title").textContent).toBe(definition.title);
  page.go("#prompt=idea-wizard");
  expect(page.get("content").textContent).toBe("Public instructions");
  page.go("#personal=idea-wizard");
  expect(page.get("detail").hidden).toBe(true);
  expect(page.get("status").textContent).toContain("personal prompt is unavailable");
  expect(page.get("content").textContent).toBe("");
  page.go("#personal=%E0%A4%A");
  expect(page.get("status").textContent).toContain("personal prompt is unavailable");
  page.go("#personal=" + entryId);
  expect(page.get("content").textContent).toBe(definition.content);
  page.button("prepare").click();
  expect(page.control("Project (required)").value).toBe("");
  page.unchangedStorage();
});

it("preserves unreadable and future records while keeping valid templates usable", async () => {
  const futureKey = PERSONAL_PROMPT_PREFIX + "10000000-0000-4000-8000-000000000003";
  const mismatchKey = PERSONAL_PROMPT_PREFIX + "10000000-0000-4000-8000-000000000004";
  const page = await openReader({ records: {
    [entryKey]: JSON.stringify(saved()),
    [secondKey]: "{broken",
    [futureKey]: JSON.stringify({ ...saved(definition, futureKey.slice(PERSONAL_PROMPT_PREFIX.length)), schemaVersion: 2 }),
    [mismatchKey]: JSON.stringify(saved()),
  } });
  expect(page.get("personal-status").textContent).toContain("3 personal prompt record(s) could not be read");
  expect(page.get("content").textContent).toBe(definition.content);
  page.go("#personal=" + secondId);
  expect(page.get("detail").hidden).toBe(true);
  expect(page.get("status").textContent).toContain("Stored records have been kept");
  page.button("copy").click();
  page.button("download-json").click();
  expect(page.writeText).not.toHaveBeenCalled();
  expect(page.downloads).toHaveLength(0);
  page.unchangedStorage();
});

it("retains inputs for unrelated changes and clears them when the selected saved revision changes or disappears", async () => {
  const page = await openReader();
  page.button("prepare").click();
  page.edit("Project (required)", "temporary project");
  page.edit("Additional context", "private context");
  page.window.localStorage.setItem(secondKey, JSON.stringify(saved({ ...definition, title: "Another copy" }, secondId)));
  page.change(secondKey);
  page.window.dispatchEvent(new page.window.Event("focus"));
  expect(page.control("Project (required)").value).toBe("temporary project");
  const next = saved({ ...definition, title: "Revised template" }, entryId, "20000000-0000-4000-8000-000000000002");
  page.window.localStorage.setItem(entryKey, JSON.stringify(next));
  page.change(entryKey);
  expect(page.get("prompt-title").textContent).toBe("Revised template");
  expect(page.get("editor").hidden).toBe(true);
  expect(page.document.querySelectorAll("#editor-fields input, #editor-fields textarea")).toHaveLength(0);
  page.button("prepare").click();
  expect(page.control("Project (required)").value).toBe("");
  expect(page.control("Additional context").value).toBe("");
  page.edit("Project (required)", "must be discarded");
  page.window.localStorage.setItem(entryKey, "{unreadable");
  page.change(entryKey);
  expect(page.get("detail").hidden).toBe(true);
  expect(page.get("content").textContent).toBe("");
  expect(page.button("copy").disabled).toBe(true);
  expect(page.button("download-json").disabled).toBe(true);
  expect(page.window.localStorage.getItem(entryKey)).toBe("{unreadable");
  page.window.localStorage.setItem(entryKey, JSON.stringify(next));
  page.window.dispatchEvent(new page.window.Event("jfp:personal-prompts-changed"));
  expect(page.get("detail").hidden).toBe(false);
  page.button("prepare").click();
  expect(page.control("Project (required)").value).toBe("");
  page.window.localStorage.removeItem(entryKey);
  page.change(entryKey);
  expect(page.get("detail").hidden).toBe(true);
  expect(page.get("status").textContent).toContain("personal prompt is unavailable");
  page.go("#my-prompts");
  expect(page.document.querySelectorAll("#results li")).toHaveLength(1);
  page.window.localStorage.clear();
  page.change(null);
  expect(page.document.querySelectorAll("#results li")).toHaveLength(0);
  expect(page.get("status").textContent).toContain("No personal prompts are saved");
});

it("discards a pending private file read after changing the saved template revision", async () => {
  const page = await openReader();
  page.button("prepare").click();
  page.edit("Project (required)", "before change");
  let finish!: (buffer: ArrayBuffer) => void;
  const file = { size: 32, type: "text/plain", arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => { finish = resolve; }) };
  const picker = page.document.querySelector<HTMLInputElement>('input[type=file][aria-label="Text file for Patch"]')!;
  Object.defineProperty(picker, "files", { configurable: true, value: [file] });
  picker.dispatchEvent(new page.window.Event("change"));
  expect(page.get("input-issue").textContent).toContain("finish loading");
  expect(page.button("copy").disabled).toBe(true);
  page.window.localStorage.setItem(entryKey, JSON.stringify(saved(definition, entryId, "20000000-0000-4000-8000-000000000002")));
  page.change(entryKey);
  page.button("prepare").click();
  finish(new TextEncoder().encode("late private file").buffer);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(page.control("Project (required)").value).toBe("");
  expect(page.control("Patch").value).toBe("");
  expect(page.get("content").textContent).not.toContain("late private file");
  expect(page.button("copy").disabled).toBe(true);
});

it("shows a recoverable library error when storage or the personal reader is unavailable", async () => {
  const blocked = await openReader({ beforeStart(window) {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new Error("Storage blocked"); });
  } });
  expect(blocked.get("personal-status").textContent).toContain("could not be fully read");
  expect(blocked.get("detail").hidden).toBe(true);
  expect(blocked.get("status").textContent).toContain("personal prompt is unavailable");
  const missing = await openReader({ helper: false });
  expect(missing.get("personal-status").textContent).toContain("My prompts reader is unavailable");
  expect(missing.get("detail").hidden).toBe(true);
  expect(missing.downloads).toHaveLength(0);
  missing.unchangedStorage();
});

it("keeps the exact personal text available through manual copy when clipboard access fails", async () => {
  const page = await openReader();
  page.writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
  page.button("copy").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const manual = page.get("manual-copy") as HTMLInputElement;
  expect(manual.hidden).toBe(false);
  expect(manual.value).toBe(definition.content);
  expect(page.get("copied").textContent).toContain("Use your device");
  page.go("#my-prompts");
  expect(manual.hidden).toBe(true);
  expect(manual.value).toBe("");
  page.unchangedStorage();
});


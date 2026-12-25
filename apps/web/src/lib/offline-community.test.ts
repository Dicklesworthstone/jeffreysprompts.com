// @vitest-environment node
import { readFileSync } from "node:fs";
import { Window, type HTMLAnchorElement, type HTMLButtonElement, type HTMLElement, type HTMLInputElement } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";
import { mountOfflinePromptEditor, offlineCommunityPrompts } from "./offline-prompt-editor";
import {
  COMMUNITY_BOOKMARK_PREFIX, COMMUNITY_BOOKMARK_CHANGE_EVENT,
  readCommunityBookmarks, writeCommunityBookmark,
} from "./swap-meet/bookmarks";

const html = readFileSync(new URL("../../public/offline.html", import.meta.url), "utf8");
const story = offlineCommunityPrompts.find((prompt) => prompt.id === "comm-2")!;
const windows: Window[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const window of windows.splice(0)) await window.happyDOM.close();
});

async function openReader(options: {
  path?: string; records?: Record<string, string>; registry?: Response | Promise<Response>;
  beforeStart?: (window: Window) => void;
} = {}) {
  const window = new Window({ url: "https://jeffreysprompts.com" + (options.path ?? "/fr/swap-meet/comm-2") });
  windows.push(window);
  for (const [key, value] of Object.entries(options.records ?? {})) window.localStorage.setItem(key, value);
  const { document } = window;
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)!;
  document.write(html.replace(inline[0], ""));
  Object.assign(window, {
    mountOfflinePromptEditor, offlineCommunityPrompts,
    readCommunityBookmarks, writeCommunityBookmark,
    COMMUNITY_BOOKMARK_PREFIX, COMMUNITY_BOOKMARK_CHANGE_EVENT,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue(options.registry ?? new Response("", { status: 503 }));
  const blobs = new Map<string, Blob>();
  const downloads: Array<{ name: string; blob: Blob }> = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = "blob:community-" + blobs.size;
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
  return { window, document, get, button, go, control, edit, downloads, writeText, fetch };
}

it("opens and searches published community prompts offline without a registry snapshot", async () => {
  const page = await openReader();
  expect(page.get("prompt-title").textContent).toBe(story.title);
  expect(page.get("content").textContent).toBe(story.content);
  expect(page.get("attribution").hidden).toBe(false);
  expect(page.get("prompt-author").textContent).toContain("JeffreysPrompts (@jeffreysprompts)");
  expect(page.get("prompt-source").getAttribute("href")).toBe(story.sourceUrl);
  expect(page.button("basket-action").hidden).toBe(true);
  page.button("copy").click();
  expect(page.writeText).toHaveBeenCalledWith(story.content);
  page.go("#community");
  const search = page.get("search") as HTMLInputElement;
  search.value = "jeffreysprompts setting";
  search.dispatchEvent(new page.window.Event("input"));
  expect(page.document.querySelectorAll("#results li")).toHaveLength(1);
  expect(page.document.querySelector("#results a")!.getAttribute("href")).toBe("#community=comm-2");
  expect(page.get("status").textContent).toBe("1 cached community prompt");
  expect(page.fetch).toHaveBeenCalledTimes(1);
  expect(page.fetch).toHaveBeenCalledWith("/registry.json");
});

it("prepares, copies and downloads community templates with original attribution and session-only inputs", async () => {
  const page = await openReader({ records: { [COMMUNITY_BOOKMARK_PREFIX + story.id]: "1" } });
  page.button("prepare").click();
  expect(page.button("copy").disabled).toBe(true);
  expect(page.button("download-md").disabled).toBe(true);
  page.edit("Genre (required)", "mystery");
  page.edit("Setting (required)", "rain $& {{GENRE}}");
  expect(page.button("download-skill").disabled).toBe(true);
  page.edit("Main character (required)", "a patient librarian");
  page.edit("Additional context", "  Private outline <context>  ");
  page.button("copy").click();
  const prepared = page.writeText.mock.lastCall![0] as string;
  expect(prepared).toContain("mystery, rain $& {{GENRE}}, a patient librarian");
  expect(prepared).toContain("  Private outline <context>  ");
  expect(page.document.querySelector("#content context")).toBeNull();
  page.button("download-md").click();
  page.button("download-skill").click();
  expect(page.downloads.map((file) => file.name)).toEqual(["comm-2.md", "comm-2.SKILL.md"]);
  for (const file of page.downloads) {
    const text = await file.blob.text();
    expect(text).toContain(prepared);
    expect(text).toContain("JeffreysPrompts (@jeffreysprompts)");
    expect(text).toContain(story.version);
    expect(text).toContain(story.sourceUrl);
    expect(text).not.toContain("/prompts/comm-2");
  }
  expect(page.window.localStorage.length).toBe(1);
  expect(page.window.localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + story.id)).toBe("1");
  expect(page.window.sessionStorage.length).toBe(0);
  page.go("#community=comm-1");
  page.go("#community=comm-2");
  page.button("prepare").click();
  expect(page.control("Genre (required)").value).toBe("");
  expect(page.control("Additional context").value).toBe("");
  expect(page.button("copy").disabled).toBe(true);
});

it("reads the online bookmark keys, keeps missing and damaged records, and updates only explicit selections", async () => {
  const page = await openReader({ path: "/de/swap-meet#saved-community", records: {
    [COMMUNITY_BOOKMARK_PREFIX + "comm-1"]: "1",
    [COMMUNITY_BOOKMARK_PREFIX + "missing"]: "1",
    [COMMUNITY_BOOKMARK_PREFIX + "broken"]: '{"saved":true}',
    "jfp-basket": '["idea-wizard"]',
  } });
  expect(page.document.querySelectorAll("#results li")).toHaveLength(2);
  expect(page.get("results").textContent).toContain("Unavailable saved community prompt: missing");
  expect(page.get("community-status").textContent).toContain("1 community bookmark(s) could not be read");
  page.go("#community=comm-2");
  page.button("community-action").click();
  expect(page.button("community-action").getAttribute("aria-pressed")).toBe("true");
  expect(page.window.localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + "comm-2")).toBe("1");
  // A removal in another tab updates the current button without altering others.
  writeCommunityBookmark(page.window.localStorage, "comm-2", false);
  page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: COMMUNITY_BOOKMARK_PREFIX + "comm-2" }));
  expect(page.button("community-action").getAttribute("aria-pressed")).toBe("false");
  writeCommunityBookmark(page.window.localStorage, "comm-2", true);
  page.window.dispatchEvent(new page.window.Event(COMMUNITY_BOOKMARK_CHANGE_EVENT));
  expect(page.button("community-action").getAttribute("aria-pressed")).toBe("true");
  page.button("community-action").click();
  expect(page.window.localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + "comm-2")).toBeNull();
  page.go("#community=missing");
  expect(page.get("status").textContent).toContain("Any saved bookmark has been kept");
  expect(page.window.localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + "missing")).toBe("1");
  expect(page.window.localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + "broken")).toBe('{"saved":true}');
  expect(page.window.localStorage.getItem("jfp-basket")).toBe('["idea-wizard"]');
  page.go("#saved-community");
  page.document.querySelector<HTMLButtonElement>('button[aria-label="Remove missing from saved community prompts"]')!.click();
  expect(page.window.localStorage.getItem(COMMUNITY_BOOKMARK_PREFIX + "missing")).toBeNull();
  expect([...readCommunityBookmarks(page.window.localStorage).ids]).toEqual(["comm-1"]);
});

it("keeps community and registry namespaces independent and retains inputs while the registry loads", async () => {
  let finish!: (response: Response) => void;
  const registry = new Promise<Response>((resolve) => { finish = resolve; });
  const page = await openReader({ registry });
  page.button("prepare").click();
  page.edit("Genre (required)", "kept during refresh");
  finish(Response.json({ prompts: [{ ...story, title: "Curated record", content: "Curated text", variables: [] }] }));
  await vi.waitFor(() => expect(page.get("editor").hidden).toBe(false));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(page.control("Genre (required)").value).toBe("kept during refresh");
  page.window.dispatchEvent(new page.window.Event("focus"));
  expect(page.control("Genre (required)").value).toBe("kept during refresh");
  page.go("#prompt=comm-2");
  expect(page.get("prompt-title").textContent).toBe("Curated record");
  expect(page.get("attribution").hidden).toBe(true);
  expect(page.button("community-action").hidden).toBe(true);
  page.button("copy").click();
  expect(page.writeText).toHaveBeenLastCalledWith("Curated text");
  page.go("#community=comm-2");
  expect(page.get("prompt-title").textContent).toBe(story.title);
});

it("still reads and prepares public templates when local storage is unavailable", async () => {
  const page = await openReader({ beforeStart(window) {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new Error("Storage blocked"); });
  } });
  expect(page.get("content").textContent).toBe(story.content);
  expect(page.get("community-status").textContent).toContain("could not be fully read");
  expect(page.button("community-action").disabled).toBe(true);
  page.button("prepare").click();
  page.edit("Genre (required)", "mystery");
  page.edit("Setting (required)", "a library");
  page.edit("Main character (required)", "a reader");
  expect(page.button("download-md").disabled).toBe(false);
});

it("reports a failed bookmark write without claiming success or losing existing saves", async () => {
  const key = COMMUNITY_BOOKMARK_PREFIX + "comm-1";
  const page = await openReader({ records: { [key]: "1" } });
  const storage = page.window.localStorage;
  vi.spyOn(storage, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  page.button("community-action").click();
  expect(page.get("community-status").textContent).toContain("could not be saved");
  expect(page.button("community-action").getAttribute("aria-pressed")).toBe("false");
  expect(storage.getItem(key)).toBe("1");
  expect(storage.getItem(COMMUNITY_BOOKMARK_PREFIX + "comm-2")).toBeNull();
  expect(page.get("copied").textContent).toBe("");
});

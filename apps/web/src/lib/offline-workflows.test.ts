// @vitest-environment node
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Window, type HTMLAnchorElement, type HTMLButtonElement, type HTMLElement, type HTMLInputElement } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import { workflows } from "@jeffreysprompts/core/prompts/workflows";
import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import { mountOfflinePromptEditor, mountOfflineWorkflowEditor, offlineWorkflowJson } from "./offline-prompt-editor";
import { readSavedWorkflowRecords, SAVED_WORKFLOW_PREFIX } from "./workflow-library-record";

const html = readFileSync(new URL("../../public/offline.html", import.meta.url), "utf8");
const prompt: Prompt = {
  id: "review", title: "Review source", description: "Review a source excerpt.",
  category: "testing", tags: ["review"], author: "Example author", version: "1.2.0", created: "2026-01-01",
  content: "Inspect {{FILES}} in {{PATH}} using {{MODE}}. {{constructor}}",
  variables: [
    { name: "FILES", label: "Source", type: "file", required: true },
    { name: "PATH", label: "Path", type: "path", default: "src" },
    { name: "MODE", label: "Mode", type: "select", options: ["quick", "deep"], default: "quick" },
  ],
};
const workflow: Workflow = {
  id: "my-review", title: "My review cycle", description: "Review and revise a draft.",
  whenToUse: ["Before publishing"],
  steps: [
    { id: "initial", promptId: "review", note: "Keep the first assessment." },
    { id: "revision", promptId: "review", note: "Use the earlier feedback." },
  ],
};
const bundle: Bundle = {
  id: "review-kit", title: "Review kit", description: "Two assessments.",
  version: "2.0.0", author: "Bundle author", updatedAt: "2026-01-01",
  promptIds: ["review", "review"], workflow: "Read the first review before revising.",
  whenToUse: ["For a second opinion"],
};
const entryId = "10000000-0000-4000-8000-000000000001";
const entryKey = SAVED_WORKFLOW_PREFIX + entryId;
const saved = (definition = workflow) => ({
  schemaVersion: 1, id: entryId, revision: "20000000-0000-4000-8000-000000000002",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
  workflow: definition,
});
const snapshot = { prompts: [prompt], workflows: [workflow], bundles: [bundle] };
const windows: Window[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const window of windows.splice(0)) await window.happyDOM.close();
});

async function openReader(options: {
  route?: string; records?: Record<string, string>; basket?: string;
  registry?: typeof snapshot | null; generated?: boolean;
} = {}) {
  const window = new Window({ url: "https://jeffreysprompts.com/offline.html" + (options.route ?? "#saved=" + entryId) });
  windows.push(window);
  const { document } = window;
  const records = options.records ?? { [entryKey]: JSON.stringify(saved()) };
  for (const [key, value] of Object.entries(records)) window.localStorage.setItem(key, value);
  if (options.basket !== undefined) window.localStorage.setItem("jfp-basket", options.basket);
  const storedEntries = () => Array.from({ length: window.localStorage.length }, (_, index) => {
    const key = window.localStorage.key(index)!;
    return [key, window.localStorage.getItem(key)];
  });
  const before = storedEntries();
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)!;
  document.write(html.replace(inline[0], ""));
  const writeText = vi.fn().mockResolvedValue(undefined);
  const registry = options.registry === undefined ? snapshot : options.registry;
  const fetch = vi.fn().mockResolvedValue(registry ? Response.json(registry) : new Response("", { status: 503 }));
  if (options.generated) {
    // The asset is intentionally gitignored. Exercise the real build entry on
    // clean checkouts too, rather than depending on a previously generated file.
    execFileSync("bun", ["run", "build:offline"], { cwd: new URL("../../", import.meta.url), timeout: 30000 });
    const asset = readFileSync(new URL("../../public/offline-prompt-editor.js", import.meta.url), "utf8");
    new Function("window", asset)(window);
  } else Object.assign(window, {
    mountOfflinePromptEditor, mountOfflineWorkflowEditor, offlineWorkflowJson,
    readSavedWorkflowRecords, SAVED_WORKFLOW_PREFIX,
  });
  const blobs = new Map<string, Blob>();
  let sequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = "blob:offline-" + ++sequence;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const downloads: Array<{ name: string; blob: Blob }> = [];
  vi.spyOn(window.HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    const blob = blobs.get(this.href);
    if (blob) downloads.push({ name: this.download, blob });
  });
  new Function("window", "document", "location", "navigator", "fetch", inline[1])(
    window, document, window.location, { clipboard: { writeText } }, fetch,
  );
  // Flush the registry response and its render before interacting with the page.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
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
  const loadFile = (label: string, file: File | object) => {
    const picker = document.querySelector<HTMLInputElement>('input[type=file][aria-label="Text file for ' + label + '"]')!;
    Object.defineProperty(picker, "files", { configurable: true, value: [file] });
    picker.dispatchEvent(new window.Event("change"));
  };
  return { window, document, button, go, control, edit, loadFile, downloads, writeText, fetch,
    unchangedStorage: () => expect(storedEntries()).toEqual(before) };
}

it("opens My workflows from the online storage format without changing any records", async () => {
  const page = await openReader({ route: "#saved-workflows" });
  expect(page.document.querySelector("#results a")?.getAttribute("href")).toBe("#saved=" + entryId);
  page.go("#saved=" + entryId);
  expect([...page.document.querySelectorAll("#members a")].map((node) => node.textContent)).toEqual(["Review source", "Review source"]);
  expect(page.document.getElementById("members")!.textContent).toContain("Use the earlier feedback.");
  expect(page.document.getElementById("guidance")!.textContent).toContain("Before publishing");
  expect(page.document.querySelector<HTMLElement>("#library-help")!.hidden).toBe(false);
  page.unchangedStorage();
  expect(page.fetch).toHaveBeenCalledTimes(1);
});

it("prepares repeated steps independently and exports attributed documents plus input-free reusable JSON", async () => {
  const page = await openReader();
  page.button("prepare").click();
  expect(page.button("copy").disabled).toBe(true);
  expect(page.button("download-md").disabled).toBe(true);
  page.edit("Step 1 Source (required)", "first $& {{MODE}}");
  expect(page.button("copy").disabled).toBe(true);
  page.edit("Step 2 Source (required)", "second private excerpt");
  page.edit("Step 1 Mode", "deep");
  page.edit("Step 2 Path", "");
  page.edit("Step 1 Constructor", "literal constructor");
  page.edit("Step 1 Additional context", "  Literal {{FILES}} <context>  ");
  page.button("copy").click();
  const prepared = page.writeText.mock.calls[0][0] as string;
  expect(prepared).toContain("Inspect first $& {{MODE}} in src using deep. literal constructor");
  expect(prepared).toContain("Inspect second private excerpt in  using quick.");
  expect(prepared).toContain("  Literal {{FILES}} <context>  ");
  expect(prepared).toContain("Keep the first assessment.");
  expect(prepared).toContain("Use the earlier feedback.");
  expect(prepared).toContain("Before publishing");
  expect(prepared).toContain("(https://jeffreysprompts.com/workflows)");
  expect(prepared).not.toContain("/workflows/my-review");
  page.button("download-md").click();
  page.button("download-skill").click();
  page.button("download-json").click();
  expect(page.downloads.map((file) => file.name)).toEqual(["my-review.md", "my-review.SKILL.md", "my-review.workflow.json"]);
  expect(await page.downloads[0].blob.text()).toBe(prepared);
  const skill = await page.downloads[1].blob.text();
  expect(skill).toContain("Inspect first $& {{MODE}}");
  expect(skill).toContain("Inspect second private excerpt");
  expect(skill).toContain("Use the earlier feedback.");
  expect(skill).toContain("source: https://jeffreysprompts.com/workflows");
  const reusable = await page.downloads[2].blob.text();
  expect(JSON.parse(reusable)).toEqual(workflow);
  expect(reusable).not.toContain("private excerpt");
  page.unchangedStorage();
  expect(page.window.sessionStorage.length).toBe(0);
  page.button("prepare").click();
  page.button("copy").click();
  expect(page.writeText.mock.lastCall![0]).toContain(prompt.content);
  expect(page.writeText.mock.lastCall![0]).not.toContain("private excerpt");
  page.button("prepare").click();
  expect(page.control("Step 2 Source (required)").value).toBe("second private excerpt");
  page.button("reset-inputs").click();
  expect(page.control("Step 2 Source (required)").value).toBe("");
  expect(page.button("copy").disabled).toBe(true);
});

it("prepares curated workflows using their real attribution rather than a custom permalink", async () => {
  const curated = workflows[0];
  const prompts = [...new Set(curated.steps.map((step) => step.promptId))]
    .map((id) => ({ ...prompt, id, content: "A ready-to-use catalog prompt.", variables: [] }));
  const page = await openReader({
    route: "#workflow=" + curated.id,
    registry: { prompts, workflows: [curated], bundles: [] },
  });
  page.button("prepare").click();
  page.button("download-md").click();
  page.button("download-skill").click();
  expect(await page.downloads[0].blob.text()).toContain("https://jeffreysprompts.com/workflows/" + curated.id);
  expect(await page.downloads[1].blob.text()).toContain("source: https://jeffreysprompts.com/workflows/" + curated.id);
});

it("prepares repeated bundle members with their authored guidance, version, and source", async () => {
  const page = await openReader({ route: "#bundle=review-kit" });
  page.button("prepare").click();
  page.edit("Step 1 Source (required)", "bundle first");
  page.edit("Step 2 Source (required)", "bundle second");
  page.button("download-md").click();
  page.button("download-skill").click();
  const md = await page.downloads[0].blob.text();
  const skill = await page.downloads[1].blob.text();
  for (const text of [md, skill]) {
    expect(text.indexOf("Inspect bundle first")).toBeLessThan(text.indexOf("Inspect bundle second"));
    expect(text).toContain(bundle.workflow);
    expect(text).toContain("For a second opinion");
    expect(text).toContain("Bundle author");
    expect(text).toContain("2.0.0");
  }
  expect(md).toContain("https://jeffreysprompts.com/prompts/review");
  expect(skill).toContain("https://jeffreysprompts.com/bundles/review-kit");
});

it("prepares the ordered basket, retains inputs on unchanged events, and resets on membership changes", async () => {
  const page = await openReader({ route: "#basket", basket: '["review","review"]' });
  page.button("prepare").click();
  page.edit("Step 1 Source (required)", "basket first");
  page.edit("Step 2 Source (required)", "basket second");
  page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: "jfp-basket" }));
  expect(page.control("Step 1 Source (required)").value).toBe("basket first");
  page.button("download-md").click();
  page.button("download-skill").click();
  for (const file of page.downloads) {
    const text = await file.blob.text();
    expect(text.indexOf("Inspect basket first")).toBeLessThan(text.indexOf("Inspect basket second"));
  }
  page.unchangedStorage();
  page.window.localStorage.setItem("jfp-basket", '["review"]');
  page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: "jfp-basket" }));
  expect(page.document.querySelector<HTMLElement>("#editor")!.hidden).toBe(true);
  expect(page.document.getElementById("editor-fields")!.childElementCount).toBe(0);
  page.button("prepare").click();
  expect(page.control("Step 1 Source (required)").value).toBe("");
  expect(page.button("copy").disabled).toBe(true);
});

it("keeps missing steps visible and blocks every prepared output while allowing reusable JSON backup", async () => {
  const missing = { ...workflow, steps: [...workflow.steps, { id: "missing", promptId: "removed", note: "Keep this authored instruction." }] };
  const page = await openReader({ records: { [entryKey]: JSON.stringify(saved(missing)) } });
  expect(page.document.getElementById("members")!.textContent).toContain("Keep this authored instruction.");
  expect(page.button("copy").disabled).toBe(true);
  page.button("prepare").click();
  page.edit("Step 1 Source (required)", "first");
  page.edit("Step 2 Source (required)", "second");
  expect(page.document.getElementById("input-issue")!.textContent).toContain("removed");
  expect(page.document.getElementById("content")!.textContent).toBe("");
  expect(page.button("copy").disabled).toBe(true);
  expect(page.button("download-md").disabled).toBe(true);
  expect(page.button("download-skill").disabled).toBe(true);
  page.button("download-json").click();
  expect(JSON.parse(await page.downloads[0].blob.text())).toEqual(missing);
  page.unchangedStorage();
});

it("recovers editable saved definitions when no cached registry is available", async () => {
  const page = await openReader({ registry: null });
  expect(page.document.getElementById("status")!.textContent).toContain("No saved catalog");
  expect(page.document.getElementById("prompt-title")!.textContent).toBe(workflow.title);
  page.button("download-json").click();
  expect(JSON.parse(await page.downloads[0].blob.text())).toEqual(workflow);
  page.button("prepare").click();
  expect(page.button("copy").disabled).toBe(true);
  expect(page.document.getElementById("input-issue")!.textContent).toContain("unavailable prompt");
  page.unchangedStorage();
});

it("shows valid records alongside damaged, mismatched, and future records without erasing any data", async () => {
  const records = {
    [entryKey]: JSON.stringify(saved()),
    [SAVED_WORKFLOW_PREFIX + "bad-json"]: "{bad",
    [SAVED_WORKFLOW_PREFIX + "wrong-id"]: JSON.stringify(saved()),
    [SAVED_WORKFLOW_PREFIX + "future"]: JSON.stringify({ ...saved(), schemaVersion: 2 }),
    [SAVED_WORKFLOW_PREFIX + "private"]: JSON.stringify({ ...saved(), inputs: { secret: "never import" } }),
  };
  const page = await openReader({ records, route: "#saved-workflows" });
  expect(page.document.querySelectorAll("#results li")).toHaveLength(1);
  expect(page.document.getElementById("library-status")!.textContent).toContain("4 saved workflow record(s) could not be read");
  page.unchangedStorage();
});

it("discards inputs when another tab edits or deletes the selected workflow", async () => {
  const page = await openReader();
  page.button("prepare").click();
  page.edit("Step 1 Source (required)", "private first");
  page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: entryKey }));
  expect(page.control("Step 1 Source (required)").value).toBe("private first");
  const changed = saved({ ...workflow, steps: workflow.steps.map((step) => ({ ...step, note: "Changed in another tab" })) });
  page.window.localStorage.setItem(entryKey, JSON.stringify(changed));
  page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: entryKey }));
  expect(page.document.querySelector<HTMLElement>("#editor")!.hidden).toBe(true);
  page.button("prepare").click();
  expect(page.control("Step 1 Source (required)").value).toBe("");
  page.window.localStorage.removeItem(entryKey);
  page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: entryKey }));
  expect(page.document.querySelector<HTMLElement>("#detail")!.hidden).toBe(true);
  expect(page.document.getElementById("editor-fields")!.childElementCount).toBe(0);
});

it("loads bounded text locally, blocks pending reads, and ignores stale reads after typing or navigation", async () => {
  const page = await openReader();
  page.button("prepare").click();
  page.edit("Step 2 Source (required)", "second");
  let resolveRead!: (buffer: ArrayBuffer) => void;
  const deferred = {
    size: 20, type: "text/plain",
    arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => { resolveRead = resolve; }),
  };
  page.loadFile("Step 1 Source (required)", deferred);
  expect(page.document.getElementById("input-issue")!.textContent).toContain("finish loading");
  expect(page.button("copy").disabled).toBe(true);
  page.edit("Step 1 Source (required)", "typed during reading");
  resolveRead(new TextEncoder().encode("late file").buffer);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(page.control("Step 1 Source (required)").value).toBe("typed during reading");
  const fileText = "literal $& {{MODE}}\r\nline two\r\n";
  page.loadFile("Step 1 Source (required)", new File([fileText], "source.ts", { type: "text/plain" }));
  await vi.waitFor(() => expect(page.control("Step 1 Source (required)").value).toContain("line two"));
  expect(page.button("copy").disabled).toBe(false);
  page.button("copy").click();
  expect(page.writeText.mock.lastCall![0]).toContain(fileText);
  page.loadFile("Step 1 Source (required)", deferred);
  page.go("#prompt=review");
  page.button("prepare").click();
  resolveRead(new TextEncoder().encode("must not populate new selection").buffer);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(page.control("Source (required)").value).toBe("");
  expect(page.button("copy").disabled).toBe(true);
  page.unchangedStorage();
});

it("rejects oversize/binary files, invalid selects, and aggregate inputs without exporting a partial chain", async () => {
  const page = await openReader();
  page.button("prepare").click();
  page.edit("Step 1 Source (required)", "first");
  page.edit("Step 2 Source (required)", "second");
  const read = vi.fn();
  page.loadFile("Step 1 Source (required)", { size: 200 * 1024 + 1, type: "text/plain", arrayBuffer: read });
  expect(read).not.toHaveBeenCalled();
  expect(page.document.getElementById("input-issue")!.textContent).toContain("200 KB");
  expect(page.button("copy").disabled).toBe(true);
  page.loadFile("Step 1 Source (required)", new File([new Uint8Array([0, 1, 2])], "binary.txt"));
  await vi.waitFor(() => expect(page.document.getElementById("input-issue")!.textContent).toContain("UTF-8"));
  expect(page.button("download-skill").disabled).toBe(true);
  page.edit("Step 1 Source (required)", "first");
  const badOption = page.document.createElement("option");
  badOption.value = "unsupported";
  page.control("Step 1 Mode").append(badOption);
  page.edit("Step 1 Mode", "unsupported");
  expect(page.document.getElementById("input-issue")!.textContent).toContain("choose one of");
  page.edit("Step 1 Mode", "quick");
  page.edit("Step 1 Source (required)", "a".repeat(140000));
  page.edit("Step 2 Source (required)", "b".repeat(140000));
  expect(page.document.getElementById("input-issue")!.textContent).toContain("256");
  expect(page.button("download-md").disabled).toBe(true);
  expect(page.document.getElementById("content")!.textContent).toBe("");
});

it("runs the generated offline helper with the shipped HTML for saved-workflow preparation", async () => {
  const page = await openReader({ generated: true });
  page.button("prepare").click();
  page.edit("Step 1 Source (required)", "generated first");
  page.edit("Step 2 Source (required)", "generated second");
  page.button("download-skill").click();
  expect(page.downloads).toHaveLength(1);
  expect(await page.downloads[0].blob.text()).toContain("Inspect generated second");
  page.unchangedStorage();
  page.go("#community=comm-2");
  expect(page.document.getElementById("prompt-title")!.textContent).toBe("Creative Story Generator");
  page.button("prepare").click();
  page.edit("Genre (required)", "mystery");
  page.edit("Setting (required)", "a library");
  page.edit("Main character (required)", "a reader");
  page.button("download-skill").click();
  expect(page.downloads).toHaveLength(2);
  expect(await page.downloads[1].blob.text()).toContain("https://jeffreysprompts.com/swap-meet/comm-2");
  expect(await page.downloads[1].blob.text()).toContain("mystery, a library, a reader");
  page.unchangedStorage();
});

// @vitest-environment node
import { readFileSync } from "node:fs";
import { Window, type HTMLAnchorElement, type HTMLButtonElement, type HTMLElement, type HTMLInputElement } from "happy-dom";
import { expect, it, vi } from "vitest";
import { mountOfflinePromptEditor } from "./offline-prompt-editor";

const html = readFileSync(new URL("../../public/offline.html", import.meta.url), "utf8");

async function openOfflineBasket(stored: string | null, hash = "#basket") {
  const window = new Window({ url: "https://jeffreysprompts.com/offline.html" + hash });
  const { document } = window;
  if (stored !== null) window.localStorage.setItem("jfp-basket", stored);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)!;
  document.write(html.replace(script[0], ""));
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue(Response.json({
    prompts: [
      { id: "one", title: "One", content: "First prompt." },
      { id: "two", title: "Two", content: "  Review {{item}}.\n", variables: [{ name: "item", type: "text", label: "Item" }] },
      {
        id: "prepare", title: "Prepare", content: "Review {{item}} with {{mode}}: {{constructor}}.",
        variables: [
          { name: "item", type: "file", required: true, label: "Item" },
          { name: "mode", type: "select", label: "Mode", options: ["deep", "quick"], default: "deep" },
        ],
      },
    ],
  }));
  Object.assign(window, { mountOfflinePromptEditor });
  new Function("window", "document", "location", "navigator", "fetch", script[1])(
    window, document, window.location, { clipboard: { writeText } }, fetch
  );
  // The reader exposes local workflows before the asynchronous catalog resolves.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await vi.waitFor(() => expect(document.querySelector<HTMLElement>("#detail")!.hidden).toBe(false));
  const go = (next: string) => {
    window.location.hash = next;
    window.dispatchEvent(new window.Event("hashchange"));
  };
  const button = (id: string) => document.querySelector<HTMLButtonElement>("#" + id)!;
  const storedBasket = () => window.localStorage.getItem("jfp-basket");
  return { window, document, go, button, writeText, storedBasket, fetch };
}

it("opens an unvisited localized permalink, copies its exact content and searches the saved catalog", async () => {
  const window = new Window({ url: "https://jeffreysprompts.com/fr/prompts/design-review" });
  const { document } = window;
  const script = html.match(/<script>([\s\S]*?)<\/script>/)!;
  document.write(html.replace(script[0], ""));
  const content = "Inspect <code> & compare\n  preserved whitespace.";
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue(Response.json({
    prompts: [
      { id: "design-review", title: "Design review", content, tags: ["architecture"] },
      { id: "other", title: "Another prompt", content: "Different content." },
    ],
  }));
  try {
    // Execute the script shipped inside the standalone HTML, with its actual DOM.
    new Function("window", "document", "location", "navigator", "fetch", script[1])(
      window, document, window.location, { clipboard: { writeText } }, fetch
    );
    await vi.waitFor(() => expect(document.querySelector("#content")?.textContent).toBe(content));
    expect(fetch).toHaveBeenCalledWith("/registry.json");
    expect(document.querySelector("#content code")).toBeNull();
    document.querySelector<HTMLButtonElement>("#copy")!.click();
    expect(writeText).toHaveBeenCalledWith(content);
    window.location.hash = "#browse";
    window.dispatchEvent(new window.Event("hashchange"));
    const search = document.querySelector("input")!;
    search.value = "architecture whitespace";
    search.dispatchEvent(new window.Event("input"));
    expect(document.querySelectorAll("#results li")).toHaveLength(1);
    expect(document.querySelector("#results a")?.getAttribute("href")).toBe("#prompt=design-review");
    window.location.hash = "#prompt=missing";
    window.dispatchEvent(new window.Event("hashchange"));
    expect(document.getElementById("status")!.textContent).toMatch(/unavailable/);
    expect(document.querySelector<HTMLElement>("#detail")!.hidden).toBe(true);
  } finally {
    await window.happyDOM.close();
  }
});

it("resolves bundle and workflow permalinks from one saved snapshot and refuses partial copies", async () => {
  const window = new Window({ url: "https://jeffreysprompts.com/es/bundles/starter" });
  const { document } = window;
  const script = html.match(/<script>([\s\S]*?)<\/script>/)!;
  document.write(html.replace(script[0], ""));
  const snapshot = {
    prompts: [
      { id: "plan", title: "Plan", content: "Plan <first>." },
      { id: "review", title: "Review", content: "Review changes." },
    ],
    bundles: [{ id: "starter", title: "Starter", promptIds: ["review", "plan"], workflow: "Read in order." }],
    workflows: [
      { id: "cycle", title: "Cycle", steps: [
        { promptId: "plan", note: "First draft" }, { promptId: "review", note: "Get feedback" },
        { promptId: "plan", note: "Revise draft" },
      ] },
      { id: "partial", title: "Partial", steps: [{ promptId: "gone" }] },
    ],
  };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue(Response.json(snapshot));
  const go = (hash: string) => {
    window.location.hash = hash;
    window.dispatchEvent(new window.Event("hashchange"));
  };
  try {
    new Function("window", "document", "location", "navigator", "fetch", script[1])(
      window, document, window.location, { clipboard: { writeText } }, fetch
    );
    await vi.waitFor(() => expect(document.querySelector("#prompt-title")?.textContent).toBe("Starter"));
    const titles = () => Array.from(document.querySelectorAll("#members a"), (a) => a.textContent);
    expect(titles()).toEqual(["Review", "Plan"]);
    expect(document.querySelector("#members a")?.getAttribute("href")).toBe("#prompt=review");
    const copy = document.querySelector<HTMLButtonElement>("#copy")!;
    copy.click();
    expect(writeText).toHaveBeenLastCalledWith("Starter\n\nRead in order.\n\n1. Review\n\nReview changes.\n\n2. Plan\n\nPlan <first>.");
    go("#workflows");
    expect(document.querySelectorAll("#results li")).toHaveLength(2);
    go("#workflow=cycle");
    expect(titles()).toEqual(["Plan", "Review", "Plan"]);
    copy.click();
    expect(writeText).toHaveBeenLastCalledWith(
      "Cycle\n\n1. Plan\n\nFirst draft\n\nPlan <first>.\n\n2. Review\n\nGet feedback\n\nReview changes.\n\n3. Plan\n\nRevise draft\n\nPlan <first>."
    );
    go("#workflow=partial");
    expect(copy.disabled).toBe(true);
    expect(document.querySelector("#members")?.textContent).toContain("gone");
    expect(document.querySelector("#status")?.textContent).toContain("incomplete");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await window.happyDOM.close();
  }
});

it("opens the online basket offline, keeps missing members, and exports the full selection in saved order", async () => {
  const { window, document, button, writeText, storedBasket, fetch } =
    await openOfflineBasket('["two","missing","one"]');
  const createObjectUrl = vi.spyOn(URL, "createObjectURL");
  let downloaded: { name: string; url: string } | undefined;
  const download = vi.spyOn(window.HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloaded = { name: this.download, url: this.href };
  });
  try {
    expect(document.querySelector("#members")!.textContent).toContain("Unavailable saved prompt: missing");
    expect(storedBasket()).toBe('["two","missing","one"]');
    expect(button("copy").disabled).toBe(true);
    expect(button("download-basket").disabled).toBe(true);
    document.querySelector<HTMLButtonElement>('button[aria-label="Remove missing from basket"]')!.click();
    expect(storedBasket()).toBe('["two","one"]');
    expect(document.getElementById("description")!.textContent).toMatch(/original templates/);
    expect(Array.from(document.querySelectorAll("#members a"), (a) => a.textContent)).toEqual(["Two", "One"]);
    button("copy").click();
    const expected = "My basket\n\n1. Two\n\n  Review {{item}}.\n\n\n2. One\n\nFirst prompt.";
    expect(writeText).toHaveBeenCalledWith(expected);
    button("download-basket").click();
    expect(downloaded).toEqual({ name: "prompt-basket.txt", url: expect.stringMatching(/^blob:/) });
    const blob = createObjectUrl.mock.calls[0][0];
    if (!(blob instanceof Blob)) throw new Error("Expected a downloadable text file");
    expect(blob.type).toBe("text/plain;charset=utf-8");
    expect(await blob.text()).toBe(expected);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    download.mockRestore();
    createObjectUrl.mockRestore();
    await window.happyDOM.close();
  }
});

it("saves and removes prompts offline using the online format and observes other tabs", async () => {
  const { window, document, go, button, storedBasket } = await openOfflineBasket(null, "#prompt=one");
  try {
    expect(button("basket-action").textContent).toBe("Add to basket");
    // An intervening save from another tab has not dispatched its storage event yet.
    window.localStorage.setItem("jfp-basket", '["two"]');
    button("basket-action").click();
    expect(storedBasket()).toBe('["two","one"]');
    expect(button("basket-action").textContent).toBe("Remove from basket");
    button("basket-action").click();
    expect(storedBasket()).toBe('["two"]');
    go("#basket");
    expect(document.querySelector("#members a")!.textContent).toBe("Two");
    window.localStorage.removeItem("jfp-basket");
    window.dispatchEvent(new window.StorageEvent("storage", { key: "jfp-basket" }));
    expect(document.getElementById("status")!.textContent).toMatch(/empty/);
    expect(document.querySelectorAll("#members li")).toHaveLength(0);
    expect(button("copy").disabled).toBe(true);
    expect(button("download-basket").disabled).toBe(true);
  } finally {
    await window.happyDOM.close();
  }
});

it("keeps a damaged basket intact and leaves catalog reading and copying available", async () => {
  const { window, document, go, button, writeText, storedBasket } = await openOfflineBasket('{"ids":["one"]}');
  try {
    expect(document.getElementById("status")!.textContent).toMatch(/could not be read/);
    go("#prompt=one");
    expect(button("basket-action").disabled).toBe(true);
    button("copy").click();
    expect(writeText).toHaveBeenCalledWith("First prompt.");
    expect(storedBasket()).toBe('{"ids":["one"]}');
  } finally {
    await window.happyDOM.close();
  }
});

it("prepares a cached prompt with shared template rules and discards private input on navigation", async () => {
  const { window, document, go, button, writeText, fetch, storedBasket } = await openOfflineBasket('["prepare"]', "#prompt=prepare");
  try {
    const template = "Review {{item}} with {{mode}}: {{constructor}}.";
    expect(button("copy").textContent).toBe("Copy original template");
    button("prepare").click();
    const fields = document.querySelectorAll<HTMLInputElement>("#editor-fields textarea, #editor-fields input:not([type=file]), #editor-fields select");
    const input = (index: number, value: string) => {
      fields[index].value = value;
      fields[index].dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    expect(fields).toHaveLength(4);
    expect(fields[1].value).toBe("deep");
    expect(button("copy").disabled).toBe(true);
    expect(document.getElementById("input-issue")!.textContent).toMatch(/Required: Item/);
    input(0, "$& {{mode}}");
    input(1, "quick");
    input(2, "literal");
    input(3, "  Context {{item}} <literal>  ");
    const prepared = "Review $& {{mode}} with quick: literal.\n\n---\n\n**Context:**\n  Context {{item}} <literal>  ";
    expect(document.getElementById("content")!.textContent).toBe(prepared);
    button("copy").click();
    expect(writeText).toHaveBeenCalledWith(prepared);

    window.dispatchEvent(new window.StorageEvent("storage", { key: "jfp-basket" }));
    expect(document.getElementById("content")!.textContent).toBe(prepared);
    const badOption = document.createElement("option");
    badOption.value = "unsupported";
    fields[1].append(badOption);
    input(1, "unsupported");
    expect(document.getElementById("input-issue")!.textContent).toMatch(/choose one of deep, quick/);
    expect(button("copy").disabled).toBe(true);
    input(1, "quick");
    input(3, "界".repeat(70000));
    expect(document.getElementById("input-issue")!.textContent).toMatch(/200 KB/);
    expect(button("copy").disabled).toBe(true);
    input(3, "a".repeat(140000));
    input(0, "b".repeat(140000));
    expect(document.getElementById("input-issue")!.textContent).toMatch(/256 KB/);
    expect(button("copy").disabled).toBe(true);
    go("#basket");
    expect(document.getElementById("editor-fields")!.children.length).toBe(0);
    button("copy").click();
    expect(writeText).toHaveBeenLastCalledWith("My basket\n\n1. Prepare\n\n" + template);
    go("#prompt=prepare");
    expect(document.getElementById("content")!.textContent).toBe(template);
    button("prepare").click();
    expect(document.querySelector<HTMLInputElement>("#editor-fields textarea")!.value).toBe("");
    expect(button("copy").disabled).toBe(true);
    expect(storedBasket()).toBe('["prepare"]');
    expect(window.localStorage.length).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await window.happyDOM.close();
  }
});

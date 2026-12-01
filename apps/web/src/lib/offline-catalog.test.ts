// @vitest-environment node
import { readFileSync } from "node:fs";
import { Window, type HTMLButtonElement, type HTMLElement } from "happy-dom";
import { expect, it, vi } from "vitest";

const html = readFileSync(new URL("../../public/offline.html", import.meta.url), "utf8");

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

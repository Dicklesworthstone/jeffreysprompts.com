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

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PromptSchema } from "@jeffreysprompts/core/prompts";
import { ToastProvider } from "@/components/ui/toast";
import ContributePage from "./page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function fill(label: RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

it("opens submission actions only for schema-valid, unique prompt IDs", () => {
  render(<ToastProvider><ContributePage /></ToastProvider>);
  expect(screen.queryByRole("link", { name: "Open GitHub issue" })).toBeNull();
  fill(/^Title$/, "Idea Wizard");
  fill(/^Description$/, "Help review a project.");
  fill(/^Tags/, "review");
  fill(/^Prompt content/, "Look for opportunities to improve the project.");
  expect(screen.getByRole("link", { name: /already in the catalog/ })).toHaveAttribute("href", "#prompt-id");
  fill(/^Prompt ID/, "3-bad--id");
  expect(screen.getByRole("link", { name: /starting with a letter/ })).toBeInTheDocument();
  fill(/^Prompt ID/, "my-review");
  fill(/^Twitter/, "invalid handle");
  expect(screen.queryByRole("button", { name: "Download prompt JSON" })).toBeNull();
  fill(/^Twitter/, "@reviewer");
  expect(screen.getByRole("link", { name: "Open GitHub issue" })).toBeInTheDocument();
});

it("hands the same prompt to GitHub and the local CLI without interpreting escapes or trimming content", async () => {
  const { container } = render(<ToastProvider><ContributePage /></ToastProvider>);
  const content = "  Explain C:\\temp\\notes, `code`, ${literal}, and {{PROJECT_NAME}}.\n  Keep this indentation.\n";
  fill(/^Title$/, "Portable prompt");
  fill(/^Description$/, "Check source text fidelity.");
  fill(/^Tags/, "review, cli, review");
  fill(/^Prompt content/, content);

  const preview = container.querySelector("pre")!.textContent!;
  const handoff = new URL(screen.getByRole("link", { name: "Open GitHub issue" }).getAttribute("href")!);
  expect(handoff.searchParams.get("body")).toContain(preview);
  const prompt = PromptSchema.parse(JSON.parse(preview));
  expect(prompt.content).toBe(content);
  expect(prompt.tags).toEqual(["review", "cli"]);

  let filename = "";
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:prompt");
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    filename = this.download;
  });
  fireEvent.click(screen.getByRole("button", { name: "Download prompt JSON" }));
  expect(filename).toBe("portable-prompt.json");
  const blob = create.mock.calls[0][0] as Blob;
  expect(PromptSchema.parse(JSON.parse(await blob.text()))).toEqual(prompt);

  fill(/^Prompt content/, content.repeat(200));
  const longIssue = new URL(screen.getByRole("link", { name: "Open GitHub issue" }).getAttribute("href")!);
  expect(longIssue.searchParams.has("body")).toBe(false);
  expect(longIssue.searchParams.get("title")).toContain("Portable prompt");
  expect(screen.getByRole("button", { name: "Copy issue body" })).toBeInTheDocument();
  expect(JSON.parse(container.querySelector("pre")!.textContent!).content).toBe(content.repeat(200));
});

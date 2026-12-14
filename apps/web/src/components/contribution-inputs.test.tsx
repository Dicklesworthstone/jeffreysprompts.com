import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { ToastProvider } from "@/components/ui/toast";
import * as clipboard from "@/lib/clipboard";
import { ContributionPreparationPreview } from "./contribution-inputs";

const template: Prompt = {
  id: "personal-review", title: "Personal review", description: "Review a private project.",
  category: "testing", tags: ["review"], author: "Author", version: "2.0.0", created: "2026-01-01",
  content: "Review {{PROJECT}} with {{STYLE}} and preserve {{UNDECLARED}}.",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "STYLE", label: "Style", type: "select", default: "Detailed", options: ["Quick", "Detailed"] },
  ],
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

it("prepares, copies and downloads both formats locally without changing the reusable definition", async () => {
  const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue({ success: true });
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network unavailable"));
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:prepared");
  const downloads: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
  const definition = JSON.stringify(template);
  render(<ToastProvider><ContributionPreparationPreview prompt={template} /></ToastProvider>);
  expect(await screen.findByText("Required inputs: Project.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Download prepared Markdown" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Preview Project"), { target: { value: "PRIVATE_PROJECT" } });
  fireEvent.change(screen.getByLabelText("Preview additional context"), { target: { value: "PRIVATE_CONTEXT" } });
  const markdown = await screen.findByLabelText("Prepared Markdown preview");
  expect(markdown).toHaveTextContent("Review PRIVATE_PROJECT with Detailed and preserve {{UNDECLARED}}.");
  expect(markdown).toHaveTextContent("PRIVATE_CONTEXT");
  expect(markdown).toHaveTextContent("https://jeffreysprompts.com/contribute");
  expect(markdown.textContent).not.toContain("/prompts/personal-review");
  fireEvent.click(screen.getByRole("button", { name: "Download prepared Markdown" }));
  expect(downloads).toEqual(["personal-review.md"]);
  expect(await (create.mock.calls[0][0] as Blob).text()).toBe(markdown.textContent);

  fireEvent.change(screen.getByLabelText("Prepared format"), { target: { value: "skill" } });
  const skill = await screen.findByLabelText("Prepared SKILL.md preview");
  expect(skill.textContent).toMatch(/^---\n/);
  expect(skill).toHaveTextContent("PRIVATE_PROJECT");
  expect(skill).toHaveTextContent("PRIVATE_CONTEXT");
  fireEvent.click(screen.getByRole("button", { name: "Copy prepared SKILL.md" }));
  await waitFor(() => expect(copy).toHaveBeenCalledWith(skill.textContent));
  fireEvent.click(screen.getByRole("button", { name: "Download prepared SKILL.md" }));
  expect(downloads).toEqual(["personal-review.md", "personal-review.SKILL.md"]);
  expect(await (create.mock.calls[1][0] as Blob).text()).toBe(skill.textContent);
  expect(JSON.stringify(template)).toBe(definition);
  expect(JSON.stringify(localStorage)).not.toMatch(/PRIVATE_PROJECT|PRIVATE_CONTEXT/);
  expect(fetch).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText("Preview Project"), { target: { value: "" } });
  expect(screen.queryByRole("button", { name: "Download prepared SKILL.md" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy prepared SKILL.md" })).toBeNull();
  expect(await screen.findByText("Required inputs: Project.")).toBeInTheDocument();
});

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PromptSchema } from "@jeffreysprompts/core/prompts";
import { ToastProvider } from "@/components/ui/toast";
import { CONTRIBUTION_DRAFT_KEY, createContributionDraft } from "@/lib/contribution-draft";
import * as clipboard from "@/lib/clipboard";
import * as communityData from "@/lib/swap-meet/data";
import ContributePage from "./page";

const navigation = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.query),
  usePathname: () => "/contribute",
}));

beforeEach(() => {
  localStorage.clear();
  navigation.query = "";
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fill(label: RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function fillPrompt(content: string) {
  fill(/^Title$/, "My reusable prompt");
  fill(/^Description$/, "Prepare useful instructions for a project.");
  fill(/^Tags/, "review, automation");
  fill(/^Prompt content/, content);
}

function definition() {
  return PromptSchema.parse(JSON.parse(screen.getByLabelText("Prompt definition").textContent!));
}

it("opens submission actions only for schema-valid, unique prompt IDs", async () => {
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
  expect(await screen.findByLabelText("Prepared Markdown preview")).toHaveTextContent("Look for opportunities");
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

it("authors every supported input type and keeps prepared examples out of the reusable definition", async () => {
  const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue({ success: true });
  render(<ToastProvider><ContributePage /></ToastProvider>);
  const content = "Review {{PROJECT}} using {{MODE}}. Read {{SOURCE}} at {{ROOT}}. Consider {{NOTES}}. Again: {{PROJECT}}.";
  fillPrompt(content);
  fill(/^Label for PROJECT$/, "Project name");
  fill(/^Description for PROJECT$/, "The project to review");
  fill(/^Input type for MODE$/, "select");
  fill(/^Choices for MODE$/, "Quick\nDetailed");
  fill(/^Default value for MODE$/, "Detailed");
  fill(/^Input type for SOURCE$/, "file");
  fill(/^Input type for ROOT$/, "path");
  fill(/^Default value for ROOT$/, "/workspace/project");
  fill(/^Input type for NOTES$/, "multiline");
  fireEvent.click(screen.getByRole("checkbox", { name: "Required input for NOTES" }));

  expect(await screen.findByText(/Required inputs: Project name, Source/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Copy prepared Markdown" })).toBeNull();
  fill(/^Preview Project name$/, "PRIVATE_PROJECT");
  fill(/^Preview Source$/, "const privateCode = 42;\nKeep this exact text.");
  fill(/^Preview Notes$/, "PRIVATE_NOTE\nSecond line");
  fill(/^Preview additional context$/, "PRIVATE_CONTEXT");
  const prepared = await screen.findByLabelText("Prepared Markdown preview");
  expect(prepared).toHaveTextContent("Review PRIVATE_PROJECT using Detailed.");
  expect(prepared).toHaveTextContent("const privateCode = 42;");
  expect(prepared).toHaveTextContent("/workspace/project");
  expect(prepared).toHaveTextContent("PRIVATE_NOTE");
  expect(prepared).toHaveTextContent("PRIVATE_CONTEXT");
  fireEvent.click(screen.getByRole("button", { name: "Copy prepared Markdown" }));
  await waitFor(() => expect(copy).toHaveBeenCalledWith(prepared.textContent));

  const prompt = definition();
  expect(prompt.content).toBe(content);
  expect(prompt.variables).toEqual([
    { name: "PROJECT", label: "Project name", type: "text", required: true, description: "The project to review" },
    { name: "MODE", label: "Mode", type: "select", required: true, options: ["Quick", "Detailed"], default: "Detailed" },
    { name: "SOURCE", label: "Source", type: "file", required: true },
    { name: "ROOT", label: "Root", type: "path", required: true, default: "/workspace/project" },
    { name: "NOTES", label: "Notes", type: "multiline", required: false },
  ]);
  const handoff = new URL(screen.getByRole("link", { name: "Open GitHub issue" }).getAttribute("href")!);
  expect(handoff.searchParams.get("body")).toContain(screen.getByLabelText("Prompt definition").textContent);
  expect(handoff.searchParams.get("body")).not.toMatch(/PRIVATE_|privateCode/);
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:typed-prompt");
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  fireEvent.click(screen.getByRole("button", { name: "Download prompt JSON" }));
  const exported = JSON.parse(await (create.mock.calls[0][0] as Blob).text());
  expect(exported).toEqual(prompt);
  expect(JSON.stringify(exported)).not.toMatch(/PRIVATE_|privateCode/);
});

it("blocks unusable variable definitions while allowing an incomplete preparation to be submitted", async () => {
  render(<ToastProvider><ContributePage /></ToastProvider>);
  fillPrompt("Choose a review style of {{MODE}} for this project.");
  fill(/^Input type for MODE$/, "select");
  expect(screen.getByText("Add at least one choice for this select input.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Download prompt JSON" })).toBeNull();
  fill(/^Choices for MODE$/, "Quick\nQuick");
  expect(screen.getByText("Each select choice must be unique.")).toBeInTheDocument();
  fill(/^Choices for MODE$/, "Quick\nDetailed");
  fill(/^Default value for MODE$/, "Unknown");
  expect(screen.getByText("The default must exactly match one of the select choices.")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Open GitHub issue" })).toBeNull();
  fill(/^Default value for MODE$/, "");
  expect(screen.getByRole("link", { name: "Open GitHub issue" })).toBeInTheDocument();
  expect(await screen.findByText("Required inputs: Mode.")).toBeInTheDocument();
  fill(/^Label for MODE$/, "   ");
  expect(screen.queryByRole("button", { name: "Download prompt JSON" })).toBeNull();
  fill(/^Label for MODE$/, "Review mode");
  fill(/^Default value for MODE$/, "Quick");
  expect(await screen.findByLabelText("Prepared Markdown preview")).toHaveTextContent("style of Quick");
  fill(/^Prompt content/, "Choose a review style of {{lowercase}} for this project.");
  expect(screen.getByText("Variable names must be UPPER_SNAKE_CASE")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Open GitHub issue" })).toBeNull();
});

it("tracks placeholders without duplicating definitions or discarding edits during content changes", async () => {
  render(<ToastProvider><ContributePage /></ToastProvider>);
  fillPrompt("Review {{PROJECT}} and {{PROJECT}} using {{MODE}}.");
  fill(/^Label for PROJECT$/, "My project");
  fill(/^Default value for PROJECT$/, "Example");
  fill(/^Input type for MODE$/, "select");
  fill(/^Choices for MODE$/, "Quick\nDetailed\n");
  fill(/^Default value for MODE$/, "Quick");
  expect(screen.getByLabelText("Choices for MODE")).toHaveValue("Quick\nDetailed\n");
  expect(definition().variables).toHaveLength(2);

  fill(/^Prompt content/, "Review {{PROJECT}} carefully, using the complete project.");
  expect(definition().variables?.map((variable) => variable.name)).toEqual(["PROJECT"]);
  expect(screen.queryByLabelText("Choices for MODE")).toBeNull();
  fill(/^Prompt content/, "Use {{MODE}} to review {{PROJECT}} and {{PROJECT}}.");
  expect(definition().variables?.map((variable) => variable.name)).toEqual(["MODE", "PROJECT"]);
  expect(screen.getByLabelText("Choices for MODE")).toHaveValue("Quick\nDetailed\n");
  expect(screen.getByLabelText("Label for PROJECT")).toHaveValue("My project");
  expect(await screen.findByLabelText("Prepared Markdown preview")).toHaveTextContent("Use Quick to review Example and Example.");
});

it("restores the authoring draft after immediate navigation without saving preview values or context", async () => {
  const { unmount } = render(<ToastProvider><ContributePage /></ToastProvider>);
  fillPrompt("Review this project named {{PROJECT}} and its conventions.");
  fill(/^Label for PROJECT$/, "Project label");
  fill(/^Description for PROJECT$/, "Describe the review target");
  fill(/^Default value for PROJECT$/, "Shared default");
  fill(/^Preview Project label$/, "SESSION_ONLY_VALUE");
  fill(/^Preview additional context$/, "SESSION_ONLY_CONTEXT");
  expect(await screen.findByLabelText("Prepared Markdown preview")).toHaveTextContent("SESSION_ONLY_VALUE");
  const exported = definition();
  unmount(); // The storage hook flushes its debounced draft on navigation.
  const saved = localStorage.getItem(CONTRIBUTION_DRAFT_KEY)!;
  expect(saved).toContain("Shared default");
  expect(saved).not.toContain("SESSION_ONLY");

  render(<ToastProvider><ContributePage /></ToastProvider>);
  expect(screen.getByLabelText("Title")).toHaveValue("My reusable prompt");
  expect(screen.getByLabelText("Label for PROJECT")).toHaveValue("Project label");
  expect(screen.getByLabelText("Preview Project label")).toHaveValue("Shared default");
  expect(screen.getByLabelText("Preview additional context")).toHaveValue("");
  expect(definition()).toEqual(exported);
  expect(await screen.findByLabelText("Prepared Markdown preview")).toHaveTextContent("Shared default");
});

it("preserves a restored draft's creation date and tolerates unfinished variable fields", async () => {
  localStorage.setItem(CONTRIBUTION_DRAFT_KEY, JSON.stringify({
    ...createContributionDraft("2025-06-12"), title: "Older draft", description: "An unfinished contribution.",
    tagsInput: "review", content: "Review {{PROJECT}} carefully and suggest practical fixes.",
    variables: [{ name: "PROJECT", label: "", type: "text", required: true, description: "", optionsText: "", defaultValue: "Example" }],
  }));
  render(<ToastProvider><ContributePage /></ToastProvider>);
  expect(screen.getByLabelText("Label for PROJECT")).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Download prompt JSON" })).toBeNull();
  fill(/^Label for PROJECT$/, "Project");
  expect(definition().created).toBe("2025-06-12");
  expect(await screen.findByLabelText("Prepared Markdown preview")).toHaveTextContent("Review Example carefully");
});

it.each([null, [], { title: 42 }, { variables: [{ type: "unknown" }] }])("opens safely with malformed saved draft %j", (saved) => {
  localStorage.setItem(CONTRIBUTION_DRAFT_KEY, JSON.stringify(saved));
  render(<ToastProvider><ContributePage /></ToastProvider>);
  expect(screen.getByLabelText("Title")).toHaveValue("");
  fill(/^Title$/, "Recovered contribution");
  expect(screen.getByLabelText("Title")).toHaveValue("Recovered contribution");
});

it("loads a preview file locally and waits for it before making the prepared copy available", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  render(<ToastProvider><ContributePage /></ToastProvider>);
  fillPrompt("Review the following source code carefully: {{SOURCE}}.");
  fill(/^Input type for SOURCE$/, "file");
  fill(/^Default value for SOURCE$/, "Example source");
  await screen.findByRole("button", { name: "Copy prepared Markdown" });
  const file = new File(["PRIVATE_FILE_CONTENT"], "source.ts", { type: "text/plain" });
  let finish!: (value: ArrayBuffer) => void;
  vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  fireEvent.change(document.getElementById("preview-SOURCE-file")!, { target: { files: [file] } });
  expect(screen.queryByRole("button", { name: "Copy prepared Markdown" })).toBeNull();
  await act(async () => finish(new TextEncoder().encode("PRIVATE_FILE_CONTENT").buffer));
  await waitFor(() => expect(screen.getByLabelText("Prepared Markdown preview")).toHaveTextContent("PRIVATE_FILE_CONTENT"));
  expect(screen.getByRole("button", { name: "Copy prepared Markdown" })).toBeInTheDocument();
  expect(JSON.stringify(definition())).not.toContain("PRIVATE_FILE_CONTENT");
  expect(fetch).not.toHaveBeenCalled();
});

it("clears the saved definition and discards a pending preview file read when starting over", async () => {
  const confirm = vi.fn().mockReturnValue(false);
  vi.stubGlobal("confirm", confirm);
  render(<ToastProvider><ContributePage /></ToastProvider>);
  fillPrompt("Review the following source code carefully: {{SOURCE}}.");
  fill(/^Input type for SOURCE$/, "file");
  const file = new File(["OLD_PREVIEW_CONTENT"], "source.ts");
  let finish!: (value: ArrayBuffer) => void;
  vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  fireEvent.change(document.getElementById("preview-SOURCE-file")!, { target: { files: [file] } });
  fireEvent.click(screen.getByRole("button", { name: "Clear draft" }));
  expect(screen.getByLabelText("Title")).toHaveValue("My reusable prompt");
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Clear draft" }));
  expect(localStorage.getItem(CONTRIBUTION_DRAFT_KEY)).toBeNull();
  expect(screen.getByLabelText("Title")).toHaveValue("");
  fillPrompt("Review the following source code carefully: {{SOURCE}}.");
  fill(/^Input type for SOURCE$/, "file");
  await act(async () => finish(new TextEncoder().encode("OLD_PREVIEW_CONTENT").buffer));
  expect(screen.getByLabelText("Preview Source")).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Copy prepared Markdown" })).toBeNull();
  expect(await screen.findByText("Required inputs: Source.")).toBeInTheDocument();
});


it("resumes each community fork separately and credits its source at submission", async () => {
  function editor() { return <ToastProvider><ContributePage /></ToastProvider>; }
  const view = render(editor());
  fill(/^Title$/, "Unrelated draft");

  navigation.query = "fork=comm-1";
  view.rerender(editor());
  expect(screen.getByLabelText(/^Title$/)).toHaveValue("Ultimate Code Review Assistant");
  expect((screen.getByLabelText(/^Prompt content/) as HTMLTextAreaElement).value).toContain("Review this code");
  expect(new URL(screen.getByRole("link", { name: "Open GitHub issue" }).getAttribute("href")!)
    .searchParams.get("body")).toContain("https://jeffreysprompts.com/swap-meet/comm-1");
  fill(/^Title$/, "My adapted review");

  navigation.query = "fork=comm-2";
  view.rerender(editor());
  expect(screen.getByLabelText(/^Title$/)).not.toHaveValue("My adapted review");
  navigation.query = "fork=comm-1";
  view.rerender(editor());
  expect(screen.getByLabelText(/^Title$/)).toHaveValue("My adapted review");

  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  fireEvent.click(screen.getByRole("button", { name: "Reset fork" }));
  expect(screen.getByLabelText(/^Title$/)).toHaveValue("Ultimate Code Review Assistant");
  navigation.query = "fork=missing";
  view.rerender(editor());
  expect(screen.getByRole("heading", { name: "Community prompt unavailable" })).toBeInTheDocument();
  navigation.query = "";
  view.rerender(editor());
  expect(screen.getByLabelText(/^Title$/)).toHaveValue("Unrelated draft");
});

it("keeps declared variables, defaults and usage guidance when forking a community template", () => {
  const source = {
    ...communityData.getCommunityPrompt("comm-2")!,
    id: "typed-community-source", title: "Typed community template",
    content: "Review {{SOURCE}} in {{MODE}} mode before publishing the change.",
    variables: [
      { name: "SOURCE", label: "Source code", type: "file" as const, required: true, description: "Code to review" },
      { name: "MODE", label: "Review mode", type: "select" as const, required: true, options: ["quick", "full"], default: "full" },
    ],
    whenToUse: ["Before publishing a change"], tips: ["Include relevant source files"],
  };
  vi.spyOn(communityData, "getCommunityPrompt").mockReturnValue(source);
  navigation.query = `fork=${source.id}`;
  render(<ToastProvider><ContributePage /></ToastProvider>);
  expect(screen.getByLabelText("Input type for SOURCE")).toHaveValue("file");
  expect(screen.getByLabelText("Label for SOURCE")).toHaveValue("Source code");
  expect(screen.getByLabelText("Input type for MODE")).toHaveValue("select");
  expect(screen.getByLabelText("Choices for MODE")).toHaveValue("quick\nfull");
  expect(screen.getByLabelText("Default value for MODE")).toHaveValue("full");
  expect(definition().variables).toEqual(source.variables);
  expect(definition().whenToUse).toEqual(source.whenToUse);
  expect(definition().tips).toEqual(source.tips);
});

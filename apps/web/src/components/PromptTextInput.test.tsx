import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptTextInput } from "./PromptTextInput";
import { MAX_PROMPT_TEXT_BYTES } from "@/lib/export-request";

function Editor({ initial = "" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return <PromptTextInput id="draft" label="Draft text" value={value} onChange={setValue} />;
}

function chooseFile(file: File) {
  fireEvent.change(document.getElementById("draft-file")!, { target: { files: [file] } });
}

afterEach(() => vi.restoreAllMocks());

describe("local prompt text files", () => {
  it("loads UTF-8 code verbatim and keeps it editable without a network request", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    render(<Editor />);
    const contents = "# Café 🚀\r\nconst text = `Keep ${HOME} literal`;\n";
    chooseFile(new File([contents], "README.md", { type: "text/markdown" }));
    const field = screen.getByRole("textbox", { name: "Draft text" });
    await waitFor(() => expect(field).toHaveValue(contents));
    fireEvent.change(field, { target: { value: "Edited file content" } });
    expect(field).toHaveValue("Edited file content");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("handles file drops and rejects multiple files without replacing the draft", async () => {
    render(<Editor initial="Existing notes" />);
    const field = screen.getByRole("textbox", { name: "Draft text" });
    const file = new File(["Dropped code"], "main.ts");
    fireEvent.drop(field, { dataTransfer: { files: [file], types: ["Files"] } });
    await waitFor(() => expect(field).toHaveValue("Dropped code"));
    fireEvent.drop(field, { dataTransfer: { files: [file, file], types: ["Files"] } });
    expect(screen.getByText("Choose one text file at a time.")).toBeInTheDocument();
    expect(field).toHaveValue("Dropped code");
  });

  it("caps file bytes, while preserving oversized pasted text for editing", async () => {
    render(<Editor initial="Keep these notes" />);
    const field = screen.getByRole("textbox", { name: "Draft text" });
    chooseFile(new File(["é".repeat(MAX_PROMPT_TEXT_BYTES / 2 + 1)], "large.txt"));
    expect(screen.getByText(/This file exceeds 200 KB/)).toBeInTheDocument();
    expect(field).toHaveValue("Keep these notes");

    const pasted = "é".repeat(MAX_PROMPT_TEXT_BYTES / 2 + 1);
    fireEvent.change(field, { target: { value: pasted } });
    expect(field).toHaveValue(pasted);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/This field exceeds 200 KB/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "Shortened excerpt" } });
    expect(field).toHaveAttribute("aria-invalid", "false");
  });

  it.each([
    new File(["not a PDF document"], "document.pdf", { type: "application/pdf" }),
    new File([new Uint8Array([0xff, 0xfe, 0x61])], "invalid-utf8.txt"),
    new File(["binary\0content"], "unknown.bin"),
    new File([], "empty.txt"),
  ])("rejects unsupported or unreadable $name and preserves prior text", async (file) => {
    render(<Editor initial="Original text" />);
    chooseFile(file);
    const field = screen.getByRole("textbox", { name: "Draft text" });
    await waitFor(() => expect(field).toHaveAttribute("aria-invalid", "true"));
    expect(field).toHaveValue("Original text");
  });

  it("does not overwrite text entered while a file is being read", async () => {
    render(<Editor initial="Before read" />);
    const file = new File(["Old file"], "slow.txt");
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    chooseFile(file);
    const field = screen.getByRole("textbox", { name: "Draft text" });
    fireEvent.change(field, { target: { value: "Newer manual text" } });
    await act(async () => finish(new TextEncoder().encode("Old file").buffer));
    expect(field).toHaveValue("Newer manual text");
    expect(screen.queryByText("Reading file…")).not.toBeInTheDocument();
  });

  it("ignores an earlier read after a newer file has loaded", async () => {
    render(<Editor />);
    const file = new File(["Older file"], "slow.txt");
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    chooseFile(file);
    chooseFile(new File(["Newer file"], "latest.txt"));
    const field = screen.getByRole("textbox", { name: "Draft text" });
    await waitFor(() => expect(field).toHaveValue("Newer file"));
    await act(async () => finish(new TextEncoder().encode("Older file").buffer));
    expect(field).toHaveValue("Newer file");
  });

  it("discards pending file content when its prompt field unmounts", async () => {
    const onChange = vi.fn();
    const { unmount } = render(<PromptTextInput id="draft" label="Draft text" value="" onChange={onChange} />);
    const file = new File(["Private old prompt context"], "slow.txt");
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    chooseFile(file);
    unmount();
    await act(async () => finish(new TextEncoder().encode("Private old prompt context").buffer));
    expect(onChange).not.toHaveBeenCalled();
  });
});

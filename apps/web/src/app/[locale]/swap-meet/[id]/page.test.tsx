import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommunityPrompt } from "@/lib/swap-meet/types";
import * as communityData from "@/lib/swap-meet/data";
import CommunityPromptDetailPage from "./page";
import { generateMetadata } from "./layout";

const navigation = vi.hoisted(() => ({ id: "comm-2" }));
const copy = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: navigation.id }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: copy }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));
vi.mock("@/hooks/use-rating", () => ({
  useRating: () => ({ summary: null, userRating: null, rate: vi.fn(), remove: vi.fn(), refresh: vi.fn(), loading: false, error: null }),
}));
vi.mock("@/hooks/useAllRatings", () => ({
  useAllRatings: () => ({ summaries: {}, loading: false, error: null, refresh: vi.fn() }),
}));
// Local preparation stays isolated here; feedback.test exercises real rating/review routes.
vi.mock("@/components/reviews/ReviewList", () => ({ ReviewList: () => null }));
vi.mock("@/components/reporting/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const downloads: Blob[] = [];
const filenames: string[] = [];
const publishedStory = communityData.getCommunityPrompt("comm-2")!;
const sourceUrl = "https://jeffreysprompts.com/swap-meet/comm-2";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  navigation.id = "comm-2";
  copy.mockResolvedValue({ success: true });
  downloads.length = 0;
  filenames.length = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    downloads.push(blob as Blob);
    return "blob:prepared-community";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    filenames.push(this.download);
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function originalDocument(name: string) {
  const href = screen.getByRole("link", { name }).getAttribute("href")!;
  return decodeURIComponent(href.slice(href.indexOf(",") + 1));
}

function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole("textbox", { name }), { target: { value } });
}

describe("community prompt preparation", () => {
  it("prepares and exports the published story offline while keeping its reusable template and attribution", async () => {
    const network = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", network);
    const persist = vi.spyOn(Storage.prototype, "setItem");
    render(<CommunityPromptDetailPage />);
    const preparation = within(screen.getByRole("region", { name: "Prepare this prompt" }));
    const preparedCopy = preparation.getByRole("button", { name: "Copy prepared prompt" });
    expect(preparedCopy).toBeDisabled();
    expect(preparation.getByRole("button", { name: "Download prepared SKILL.md" })).toBeDisabled();

    const originalMarkdown = originalDocument("Download original Markdown");
    const originalSkill = originalDocument("Download original SKILL.md");
    expect(originalMarkdown).toContain("{{GENRE}}");
    expect(originalSkill).toContain("{{MAIN_CHARACTER}}");
    for (const document of [originalMarkdown, originalSkill]) {
      expect(document).toContain(sourceUrl);
      expect(document).toContain("JeffreysPrompts (@jeffreysprompts)");
      expect(document).not.toContain("/prompts/comm-2");
    }
    expect(originalSkill).toContain("version: 1.1.0");

    fill("Step 1 Genre", "Mystery $& {{STAYS_LITERAL}}");
    fill("Step 1 Setting", "A library after midnight");
    fill("Step 1 Main character", "A retired detective");
    fill("Step 1 additional context", "Keep `code`, ${literal}, and\nPRIVATE_NOTES exactly.");
    expect(preparedCopy).toBeEnabled();
    fireEvent.click(preparedCopy);
    await waitFor(() => expect(copy).toHaveBeenCalledOnce());
    const preparedContent = copy.mock.calls[0][0] as string;
    expect(preparedContent).toContain("Mystery $& {{STAYS_LITERAL}}, A library after midnight, A retired detective");
    expect(preparedContent).toContain("**Context:**\nKeep `code`, ${literal}, and\nPRIVATE_NOTES exactly.");
    expect(preparedContent).not.toContain("{{GENRE}}");

    await waitFor(() => expect(preparedCopy).toBeEnabled());
    fireEvent.click(preparation.getByRole("button", { name: "Download prepared Markdown" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(filenames[0]).toBe("comm-2-prepared.md");
    await waitFor(() => expect(preparedCopy).toBeEnabled());
    fireEvent.click(preparation.getByRole("button", { name: "Download prepared SKILL.md" }));
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(filenames[1]).toBe("comm-2-prepared.SKILL.md");
    for (const blob of downloads) {
      const document = await blob.text();
      expect(document).toContain(preparedContent);
      expect(document).toContain(sourceUrl);
      expect(document).toContain("JeffreysPrompts (@jeffreysprompts)");
      expect(document).not.toContain("/prompts/comm-2");
    }

    expect(originalDocument("Download original Markdown")).toBe(originalMarkdown);
    expect(originalDocument("Download original SKILL.md")).toBe(originalSkill);
    fireEvent.click(screen.getByRole("button", { name: "Copy template" }));
    await waitFor(() => expect(copy).toHaveBeenLastCalledWith(publishedStory.content));
    expect(publishedStory.content).toContain("{{GENRE}}");
    expect(network).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("uses declared input types and usage guidance, blocks in-flight file reads, and isolates different prompt sessions", async () => {
    const typed: CommunityPrompt = {
      ...publishedStory, id: "community-source-review", title: "Typed community review", version: "2.0.0",
      content: "Review {{SOURCE}} at {{PATH}} in {{MODE}} mode. Notes: {{NOTES}}.",
      variables: [
        { name: "SOURCE", label: "Source", type: "file", required: true },
        { name: "PATH", label: "Path", type: "path", default: "src/main.ts" },
        { name: "MODE", label: "Mode", type: "select", options: ["quick", "full"], default: "quick" },
        { name: "NOTES", label: "Notes", type: "multiline" },
      ],
      whenToUse: ["Before publishing a change"], tips: ["Attach the relevant source file"],
    };
    const originalGet = communityData.getCommunityPrompt;
    vi.spyOn(communityData, "getCommunityPrompt").mockImplementation((id) => id === typed.id ? typed : originalGet(id));
    navigation.id = typed.id;
    const view = render(<CommunityPromptDetailPage />);
    expect(screen.getByRole("textbox", { name: "Step 1 Path" })).toHaveValue("src/main.ts");
    expect(screen.getByRole("combobox", { name: "Step 1 Mode" })).toHaveValue("quick");
    fireEvent.change(screen.getByRole("combobox", { name: "Step 1 Mode" }), { target: { value: "full" } });
    fill("Step 1 Notes", "Line one\nLine two");
    fill("Step 1 additional context", "Only for this review");

    let completeRead!: (buffer: ArrayBuffer) => void;
    const file = new File(["const n = 1;"], "main.ts", { type: "text/plain" });
    vi.spyOn(file, "arrayBuffer").mockImplementation(() => new Promise((resolve) => { completeRead = resolve; }));
    const source = screen.getByRole("textbox", { name: "Step 1 Source" });
    fireEvent.change(document.getElementById(source.id + "-file")!, { target: { files: [file] } });
    const preparedCopy = screen.getByRole("button", { name: "Copy prepared prompt" });
    expect(preparedCopy).toBeDisabled();
    await act(async () => completeRead(new TextEncoder().encode("const n = 1;").buffer));
    await waitFor(() => expect(preparedCopy).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download prepared SKILL.md" }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    const skill = await downloads[0].text();
    expect(skill).toContain("Review const n = 1; at src/main.ts in full mode. Notes: Line one\nLine two.");
    expect(skill).toContain("Before publishing a change");
    expect(skill).toContain("Attach the relevant source file");
    expect(skill).toContain("version: 2.0.0");
    expect(skill).toContain('source: "https://jeffreysprompts.com/swap-meet/community-source-review"');

    navigation.id = "comm-2";
    view.rerender(<CommunityPromptDetailPage />);
    expect(screen.getByRole("textbox", { name: "Step 1 Genre" })).toHaveValue("");
    expect(screen.getByRole("textbox", { name: "Step 1 additional context" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Copy prepared prompt" })).toBeDisabled();
    expect(screen.queryByText("Only for this review")).not.toBeInTheDocument();
  });

  it("does not offer exports for an unavailable community prompt", () => {
    navigation.id = "missing";
    render(<CommunityPromptDetailPage />);
    expect(screen.getByRole("heading", { name: "Prompt not found" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Prepare this prompt" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Download original SKILL.md" })).not.toBeInTheDocument();
    expect(downloads).toHaveLength(0);
  });

  it("names the prompt in the page title, and keeps an unknown address out of search results", async () => {
    const about = (id: string) => generateMetadata({ children: null, params: Promise.resolve({ id }) });
    expect(await about("comm-2")).toMatchObject({ title: publishedStory.title });
    expect((await about("comm-2")).robots).toBeUndefined();
    expect((await about("missing")).robots).toEqual({ index: false, follow: true });
  });
});

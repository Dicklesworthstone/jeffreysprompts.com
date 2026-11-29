import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import { POST } from "@/app/api/export/route";
import { PromptContent } from "./PromptContent";

const copy = vi.fn().mockResolvedValue({ success: true });
const showError = vi.fn();
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => copy(...args),
  copyTextPromiseToClipboard: async (text: Promise<string>) => copy(await text),
}));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: vi.fn(), error: (...args: unknown[]) => showError(...args) }),
}));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));
vi.mock("@/components/RelatedPrompts", () => ({ RelatedPrompts: () => null }));
vi.mock("@/components/ChangelogAccordion", () => ({ ChangelogAccordion: () => null }));
vi.mock("@/components/reviews", () => ({ ReviewList: () => null }));
vi.mock("@/components/reporting/ReportDialog", () => ({ ReportDialog: () => null }));
vi.mock("@/components/sharing/ShareDialog", () => ({ ShareDialog: () => null }));
vi.mock("@/lib/rate-limit", () => ({
  createRateLimiter: () => ({ check: async () => ({ allowed: true }) }),
  getTrustedClientIp: () => "127.0.0.1",
}));

describe("PromptContent compiled exports", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    // Exercise the real export route and core compiler at the network boundary.
    globalThis.fetch = vi.fn(async (input, init) => {
      if (input === "/api/export") {
        return POST(new NextRequest("http://localhost/api/export", init));
      }
      return Response.json({});
    }) as typeof fetch;
  });

  afterEach(() => vi.restoreAllMocks());

  it("downloads the preview's context and installs the same compiled content", async () => {
    const prompt = getPrompt("idea-wizard")!;
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:prompt");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PromptContent prompt={prompt} />);
    const context = "Review project café. Keep $(printf literal) as text.";
    fireEvent.change(screen.getByPlaceholderText(/Paste code, documentation/), { target: { value: context } });

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    const compiled = copy.mock.calls[0][0] as string;
    expect(compiled).toBe(`${prompt.content}\n\n---\n\n**Context:**\n${context}`);

    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(1));
    const skill = await (createUrl.mock.calls[0][0] as Blob).text();
    expect(skill).toContain(compiled);
    expect(skill).toContain("name: idea-wizard");

    await waitFor(() => expect(screen.getByRole("button", { name: "Install" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(2));
    expect(copy.mock.calls[1][0]).toContain(skill);
    expect(copy.mock.calls[1][0]).toContain("<< 'JFP_SKILL'");
    expect(showError).not.toHaveBeenCalled();
  });

  it("displays authored defaults and rejects missing required variables", () => {
    const prompt = {
      ...getPrompt("idea-wizard")!,
      content: "Review {{PROJECT}} for {{ENV}}",
      variables: [
        { name: "PROJECT", label: "Project", type: "text" as const, required: true },
        { name: "ENV", label: "Environment", type: "select" as const, default: "staging", options: ["staging", "production"] },
      ],
    };
    render(<PromptContent prompt={prompt} />);
    expect(screen.getByRole("combobox", { name: "Environment" })).toHaveTextContent("staging");
    expect(screen.getByText("Review {{PROJECT}} for staging")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(copy).not.toHaveBeenCalled();
    expect(showError).toHaveBeenCalledTimes(3);
    expect(showError).toHaveBeenCalledWith("Complete the prompt", "Required: Project.");
  });
});

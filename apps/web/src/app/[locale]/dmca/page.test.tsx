import { NextRequest } from "next/server";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import DmcaPage from "./page";

describe("DMCA page", () => {
  it("keeps the notice and offers the same text by email when this site cannot store it", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    // The store picks its storage once, when it loads.
    vi.resetModules();
    const { POST } = await import("@/app/api/dmca/route");
    const answers: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const answer = await POST(new NextRequest(new URL(url, "http://localhost"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: String(init?.body),
      }));
      answers.push(answer.status);
      return answer;
    }));

    render(<ToastProvider><DmcaPage /></ToastProvider>);
    const type = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type(/^Claimant name/, "Ada Example");
    type(/^Claimant email/, "ada@example.com");
    type(/^Claimant address/, "1 Example Street");
    type(/^Describe the copyrighted work/, "My poem & its title");
    type(/^Infringing content URL/, "https://jeffreysprompts.com/prompts/idea-wizard");
    type(/^Electronic signature/, "Ada Example");
    type(/^Signature date/, "2026-12-24");
    const statements = screen.getAllByRole("checkbox");
    statements.forEach((statement) => fireEvent.click(statement));
    fireEvent.click(screen.getByRole("button", { name: "Submit DMCA request" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("could not be filed from here");
    expect(answers).toEqual([503]);
    expect(screen.getByLabelText(/^Electronic signature/)).toHaveValue("Ada Example");
    const email = new URL(screen.getByRole("link", { name: "Send it by email instead" }).getAttribute("href")!);
    expect(email.pathname).toBe("support@jeffreysprompts.com");
    const text = decodeURIComponent(email.search.split("&body=")[1]);
    expect(text).toContain("Copyrighted work: My poem & its title");
    expect(text).toContain("Signature: Ada Example, 2026-12-24");
    for (const statement of statements) {
      expect(text).toContain(statement.closest("label")!.textContent);
    }
  }, 20_000);
});

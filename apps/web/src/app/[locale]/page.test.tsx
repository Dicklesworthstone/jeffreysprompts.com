import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { RegistryProvider } from "@/contexts/registry-context";
import Home from "./page";

const navigation = vi.hoisted(() => ({
  params: new URLSearchParams("q=quasarlattice"),
  router: { push: vi.fn(), replace: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => navigation.params,
  usePathname: () => "/",
  useRouter: () => navigation.router,
}));

// Keep the test focused on Home's real filtering/search state. Animation-heavy
// presentation and separately loaded recommendation/modal panels are excluded.
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/components/Hero", () => ({ Hero: () => null }));
vi.mock("@/components/PromptGrid", () => ({
  PromptGrid: ({ prompts }: { prompts: Prompt[] }) => (
    <ul aria-label="Browse results">{prompts.map((prompt) => <li key={prompt.id}>{prompt.title}</li>)}</ul>
  ),
}));
vi.mock("@/hooks/useAllRatings", () => ({
  useAllRatings: () => ({ summaries: {}, loading: false }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Home catalog refresh", () => {
  it("updates an existing browse query and tag filters when the shared catalog arrives", async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(pending));
    render(<RegistryProvider><Home /></RegistryProvider>);
    expect(screen.getByRole("list", { name: "Browse results" }).children).toHaveLength(0);

    const freshPrompt: Prompt = {
      ...prompts[0], id: "quasarlattice-blueprint", title: "Quasarlattice Blueprint",
      category: "debugging", tags: ["fresh-catalog"], featured: false,
    };
    await act(async () => {
      resolve(Response.json({
        schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
        prompts: [freshPrompt], meta: { promptCount: 1 },
      }));
    });

    await waitFor(() => expect(screen.getByText(freshPrompt.title)).toBeInTheDocument());
    expect(screen.getByRole("list", { name: "Browse results" }).children).toHaveLength(1);
    expect(screen.getByText("fresh-catalog")).toBeInTheDocument();
    expect(screen.getByText(/1 prompt matching/)).toBeInTheDocument();
  });
});

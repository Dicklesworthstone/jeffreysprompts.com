import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import type { RatingSummary } from "@/lib/ratings/rating-store";
import { RegistryProvider } from "@/contexts/registry-context";
import Home from "./page";

const ratings = vi.hoisted(() => ({ summaries: {} as Record<string, RatingSummary> }));
const navigation = vi.hoisted(() => ({
  params: new URLSearchParams("q=quasarlattice") as URLSearchParams | null,
  router: { push: vi.fn(), replace: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => {
    if (!navigation.params) throw new Error("There is no address while the page is being built");
    return navigation.params;
  },
  usePathname: () => "/",
  useRouter: () => navigation.router,
}));

// Keep the test focused on Home's real filtering/search state. Animation-heavy
// presentation and separately loaded recommendation/modal panels are excluded.
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/components/Hero", () => ({ Hero: () => null }));
vi.mock("@/components/landing", () => ({
  FeaturedPromptsSection: ({ prompts }: { prompts: Prompt[] }) => (
    <ul aria-label="Featured prompts">{prompts.map((prompt) => <li key={prompt.id}>{prompt.title}</li>)}</ul>
  ),
  ForYouPromptsSection: () => null,
}));
vi.mock("@/components/PromptGrid", () => ({
  PromptGrid: ({ prompts }: { prompts: Prompt[] }) => (
    <ul aria-label="Browse results">{prompts.map((prompt) => <li key={prompt.id}>{prompt.title}</li>)}</ul>
  ),
}));
vi.mock("@/hooks/useAllRatings", () => ({
  useAllRatings: () => ({ ...ratings, loading: false }),
}));

afterEach(() => {
  cleanup();
  navigation.params = new URLSearchParams("q=quasarlattice");
  ratings.summaries = {};
  vi.unstubAllGlobals();
});

describe("Home as it is built", () => {
  it("holds the prompts, not an empty placeholder, before the address is known", () => {
    navigation.params = null;
    const page = document.createElement("div");
    page.innerHTML = renderToString(<RegistryProvider><Home /></RegistryProvider>);

    expect(within(page).getByRole("heading", { level: 2 })).toHaveTextContent("Browse All Prompts");
    const shown = within(page).getAllByRole("listitem").map((item) => item.textContent);
    expect(new Set(shown)).toEqual(new Set(prompts.map((prompt) => prompt.title)));
  });
});

describe("Home catalog refresh", () => {
  it("uses published curation on the landing page without duplicating cards in browse or hiding search matches", async () => {
    navigation.params = new URLSearchParams();
    const catalog = Array.from({ length: 8 }, (_, index): Prompt => ({
      ...prompts[0], id: "curation-" + index, title: "Curation prompt " + index,
      featured: index === 0,
    }));
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
      if (url.startsWith("/api/featured?")) {
        const type = new URL(url, "https://jeffreysprompts.test").searchParams.get("type");
        const selected = type === "staff_pick" ? [catalog[6], catalog[2]] : [catalog[6], catalog[7]];
        return Promise.resolve(Response.json({
          success: true,
          data: selected.map(prompt => ({ resourceType: "prompt", featureType: type, resourceId: prompt.id })),
        }));
      }
      return Promise.resolve(Response.json({
        schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
        prompts: catalog, meta: { promptCount: catalog.length },
      }));
    }));
    const tree = () => <RegistryProvider><Home /></RegistryProvider>;
    const { rerender } = render(tree());
    await waitFor(() => expect(Array.from(
      screen.getByRole("list", { name: "Featured prompts" }).children,
      item => item.textContent,
    )).toEqual([catalog[6].title, catalog[2].title, catalog[7].title]));
    const browse = screen.getByRole("list", { name: "Browse results" });
    expect(browse.children).toHaveLength(5);
    expect(browse).not.toHaveTextContent(catalog[6].title);
    expect(browse).not.toHaveTextContent(catalog[2].title);
    expect(browse).not.toHaveTextContent(catalog[7].title);
    expect(browse).toHaveTextContent(catalog[0].title);

    navigation.params = new URLSearchParams("q=curation");
    rerender(tree());
    await waitFor(() => expect(screen.getByRole("list", { name: "Browse results" }).children).toHaveLength(8));
    expect(screen.queryByRole("list", { name: "Featured prompts" })).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Browse results" })).toHaveTextContent(catalog[6].title);
  });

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

  it("exposes the whole catalog and applies ratings and sorting before paging", async () => {
    const catalog = Array.from({ length: 510 }, (_, index): Prompt => ({
      ...prompts[0], id: `quasarlattice-${String(index).padStart(3, "0")}`,
      title: `Quasarlattice ${index}`, featured: false, category: "debugging",
    }));
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
      prompts: catalog, meta: { promptCount: catalog.length },
    }))));
    const tree = () => <RegistryProvider><Home /></RegistryProvider>;
    const { rerender } = render(tree());
    const grid = screen.getByRole("list", { name: "Browse results" });
    await waitFor(() => expect(screen.getByText(/510 prompts matching/)).toBeInTheDocument());
    expect(grid.children).toHaveLength(48);
    fireEvent.click(screen.getByRole("button", { name: "Show more prompts" }));
    expect(grid.children).toHaveLength(96);

    const firstPageTitles = new Set(Array.from(grid.children, (card) => card.textContent));
    const best = catalog.find((prompt) => !firstPageTitles.has(prompt.title))!;
    ratings.summaries[best.id] = {
      contentType: "prompt", contentId: best.id, total: 2, upvotes: 2,
      downvotes: 0, approvalRate: 100, lastUpdated: null,
    };
    navigation.params = new URLSearchParams("q=quasarlattice&sort=rating");
    rerender(tree());
    const sorted = screen.getByRole("list", { name: "Browse results" });
    expect(sorted.children).toHaveLength(48);
    expect(sorted.firstElementChild).toHaveTextContent(best.title);

    navigation.params = new URLSearchParams("q=quasarlattice&minRating=90");
    rerender(tree());
    expect(screen.getByRole("list", { name: "Browse results" }).children).toHaveLength(1);
    expect(screen.getByRole("list", { name: "Browse results" })).toHaveTextContent(best.title);
    const categories = screen.getByRole("group", { name: "Filter by category" });
    const category = within(categories).getByRole("button", { name: /debugging/i });
    expect(within(category).getByText("1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show more prompts" })).not.toBeInTheDocument();

    navigation.params = new URLSearchParams();
    rerender(tree());
    await waitFor(() => expect(screen.getByText("504 prompts to browse")).toBeInTheDocument());
    const browse = screen.getByRole("list", { name: "Browse results" });
    // Six entries are already shown in the landing page's featured section.
    for (let page = 1; page < Math.ceil(504 / 48); page++) {
      fireEvent.click(screen.getByRole("button", { name: "Show more prompts" }));
    }
    expect(browse.children).toHaveLength(504);
    expect(browse.lastElementChild).toHaveTextContent(catalog[509].title);
    expect(screen.queryByRole("button", { name: "Show more prompts" })).not.toBeInTheDocument();
  });
});

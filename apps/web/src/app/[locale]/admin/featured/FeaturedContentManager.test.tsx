import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextRequest } from "next/server";
import { GET, POST, PATCH, DELETE } from "@/app/api/admin/featured/route";
import { createFeaturedContent, getFeaturedContent, listFeaturedContent } from "@/lib/featured/featured-store";
import FeaturedContentManager from "./FeaturedContentManager";

vi.mock("next/link", () => ({
  default: ({ href, ...props }: React.ComponentProps<"a">) => <a href={href} {...props} />,
}));

const TOKEN = "featured-admin-test-token";
const TOKEN_KEY = "jfp_admin_token_v1";
let failMutation: boolean;
let fetchMock: ReturnType<typeof vi.fn>;
const handlers = { GET, POST, PATCH, DELETE };

async function routeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "https://jeffreysprompts.test");
  if (url.pathname !== "/api/admin/featured") throw new Error("Unexpected request: " + url);
  const method = (init?.method ?? "GET") as keyof typeof handlers;
  if (method !== "GET" && failMutation) {
    failMutation = false;
    return Response.json({ success: false, error: "storage_unavailable" }, { status: 503 });
  }
  return handlers[method](new NextRequest(url, { ...init, signal: init?.signal ?? undefined }));
}

function seed(resourceId: string, position = 0, extra = {}) {
  return createFeaturedContent({
    resourceType: "prompt", resourceId, featureType: "staff_pick",
    featuredBy: "super_admin", headline: resourceId, position, ...extra,
  });
}

beforeEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_featured_content_store__;
  window.sessionStorage.clear();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_ADMIN_TOKEN", TOKEN);
  vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  failMutation = false;
  fetchMock = vi.fn(routeFetch);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

async function openManager() {
  window.sessionStorage.setItem(TOKEN_KEY, TOKEN);
  render(<FeaturedContentManager />);
  await waitFor(() => expect(screen.queryByText("Loading featured content…")).not.toBeInTheDocument());
  await waitFor(() => expect(screen.getByLabelText("Resource ID")).toBeEnabled());
}

describe("featured content operator flow", () => {
  it("applies session access explicitly and clears the inventory when access changes", async () => {
    seed("Existing pick");
    render(<FeaturedContentManager />);
    await screen.findByText("Enter a valid administrator token to manage featured content.");
    const callsBeforeTyping = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: "  " + TOKEN + "  " } });
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeTyping);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    await screen.findByRole("article", { name: "Existing pick" });
    expect(window.sessionStorage.getItem(TOKEN_KEY)).toBe(TOKEN);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).not.toContain(TOKEN);
    expect(new Headers(init.headers).get("x-jfp-admin-token")).toBe(TOKEN);
    expect(init.cache).toBe("no-store");

    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token to manage featured content.");
    expect(screen.queryByRole("article", { name: "Existing pick" })).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it("creates a scheduled item through the real API with local times converted to ISO", async () => {
    await openManager();
    fireEvent.change(screen.getByLabelText("Resource ID"), { target: { value: "idea-wizard" } });
    fireEvent.change(screen.getByLabelText("Headline (optional)"), { target: { value: "Next week's pick" } });
    fireEvent.change(screen.getByLabelText("Description (optional)"), { target: { value: "Plan the next iteration." } });
    fireEvent.change(screen.getByLabelText("Start time (optional)"), { target: { value: "2099-12-02T09:30" } });
    fireEvent.change(screen.getByLabelText("End time (optional)"), { target: { value: "2099-12-02T11:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Add featured content" }));

    const article = await screen.findByRole("article", { name: "Next week's pick" });
    expect(within(article).getByText("Scheduled")).toBeInTheDocument();
    expect(within(article).getByRole("link", { name: "View" })).toHaveAttribute("href", "/prompts/idea-wizard");
    expect(listFeaturedContent()).toHaveLength(0);
    const scheduled = listFeaturedContent({ includeInactive: true, includeExpired: true })[0];
    expect(scheduled).toMatchObject({
      resourceId: "idea-wizard", featuredBy: "super_admin", description: "Plan the next iteration.",
      startAt: new Date("2099-12-02T09:30").toISOString(), endAt: new Date("2099-12-02T11:00").toISOString(),
    });
    expect(screen.getByLabelText("Resource ID")).toHaveValue("");
  });

  it("keeps an unsaved draft on storage failure and permits an explicit retry", async () => {
    await openManager();
    fireEvent.change(screen.getByLabelText("Resource ID"), { target: { value: "readme-reviser" } });
    fireEvent.change(screen.getByLabelText("Headline (optional)"), { target: { value: "Documentation pick" } });
    failMutation = true;
    fireEvent.click(screen.getByRole("button", { name: "Add featured content" }));
    await screen.findByText(/Your changes have not been confirmed/);
    expect(screen.getByLabelText("Resource ID")).toHaveValue("readme-reviser");
    expect(screen.getByLabelText("Headline (optional)")).toHaveValue("Documentation pick");
    expect(listFeaturedContent()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Add featured content" }));
    await screen.findByRole("article", { name: "Documentation pick" });
    expect(listFeaturedContent()).toHaveLength(1);
  });

  it("edits, reorders and deactivates persisted items through the same API used by the public feed", async () => {
    const first = seed("First pick", 0);
    const second = seed("Second pick", 1);
    await openManager();
    fireEvent.click(screen.getByRole("button", { name: "Edit Second pick" }));
    expect(screen.getByLabelText("Resource ID")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Headline (optional)"), { target: { value: "Revised pick" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("article", { name: "Revised pick" });
    expect(getFeaturedContent(second.id)?.headline).toBe("Revised pick");

    fireEvent.change(screen.getByLabelText("Filter by feature type"), { target: { value: "staff_pick" } });
    const move = await screen.findByRole("button", { name: "Move Revised pick up" });
    fireEvent.click(move);
    await screen.findByText("Order updated.");
    await waitFor(() => expect(screen.getAllByRole("article")[0]).toHaveAttribute("aria-label", "Revised pick"));
    expect(listFeaturedContent().map(item => item.id)).toEqual([second.id, first.id]);

    fireEvent.click(screen.getByRole("button", { name: "Remove Revised pick" }));
    await screen.findByText("Featured content removed.");
    const removed = await screen.findByRole("article", { name: "Revised pick" });
    expect(await within(removed).findByText("Removed")).toBeInTheDocument();
    expect(getFeaturedContent(second.id)?.isActive).toBe(false);
    expect(listFeaturedContent().map(item => item.id)).toEqual([first.id]);
  });

  it("preserves an unchanged schedule's seconds when editing the headline", async () => {
    const endAt = "2099-12-02T11:00:27.123Z";
    const item = seed("Timed pick", 0, { startAt: "2099-12-02T09:30:12.456Z", endAt });
    await openManager();
    fireEvent.click(screen.getByRole("button", { name: "Edit Timed pick" }));
    fireEvent.change(screen.getByLabelText("Headline (optional)"), { target: { value: "Updated headline" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("article", { name: "Updated headline" });
    expect(getFeaturedContent(item.id)?.endAt).toBe(endAt);
    expect(getFeaturedContent(item.id)?.startAt).toBe("2099-12-02T09:30:12.456Z");
  });

  it("loads later pages and reorders using current server neighbors outside the page", async () => {
    for (let index = 0; index < 21; index += 1) seed("Pick " + index, index);
    await openManager();
    fireEvent.change(screen.getByLabelText("Filter by feature type"), { target: { value: "staff_pick" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Next" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const last = await screen.findByRole("article", { name: "Pick 20" });
    fireEvent.click(within(last).getByRole("button", { name: "Move Pick 20 up" }));
    await screen.findByText("Order updated.");
    expect(listFeaturedContent({ limit: 30 }).map(item => item.resourceId).slice(-2)).toEqual(["Pick 20", "Pick 19"]);
    await screen.findByRole("article", { name: "Pick 19" });
  });

  it("rejects an invalid schedule before making a mutation request", async () => {
    await openManager();
    fireEvent.change(screen.getByLabelText("Resource ID"), { target: { value: "idea-wizard" } });
    fireEvent.change(screen.getByLabelText("Start time (optional)"), { target: { value: "2099-12-02T11:00" } });
    fireEvent.change(screen.getByLabelText("End time (optional)"), { target: { value: "2099-12-02T09:00" } });
    fireEvent.submit(screen.getByRole("form", { name: "Add featured content" }));
    expect(await screen.findByText("Choose an end time after the start time.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([, init]) => !init.method || init.method === "GET")).toBe(true);
    expect(screen.getByLabelText("Resource ID")).toHaveValue("idea-wizard");
  });

  it("ignores an old inventory response after the administrator clears access", async () => {
    window.sessionStorage.setItem(TOKEN_KEY, TOKEN);
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    render(<FeaturedContentManager />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token to manage featured content.");
    const stale = seed("Old private inventory");
    await act(async () => { finish(Response.json({
      success: true, data: [stale],
      stats: { total: 1, active: 1, byType: { staff_pick: 1, featured: 0, spotlight: 0 } },
      meta: { count: 1, page: 1, total: 1, totalPages: 1, limit: 20 },
    })); });
    await waitFor(() => expect(screen.queryByText("Old private inventory")).not.toBeInTheDocument());
  });
});

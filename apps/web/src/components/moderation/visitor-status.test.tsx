import { NextIntlClientProvider } from "next-intl";
import { NextRequest } from "next/server";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VisitorStatus } from "./visitor-status";
import { GET } from "@/app/api/moderation/status/route";
import { createModerationAction, reverseModerationAction } from "@/lib/moderation/action-repository";
import { createUserIdCookieValue } from "@/lib/user-id";

vi.unmock("next-intl");
const VISITOR = "visitor-status-component-test";

function clearActions() {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_moderation_action_store__;
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.stubEnv("JFP_USER_ID_SECRET", "visitor-status-ui-test-signing-secret");
  vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
  clearActions();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  clearActions();
});

function renderStatus() {
  return render(<NextIntlClientProvider locale="es" messages={{}} timeZone="UTC"><VisitorStatus /></NextIntlClientProvider>);
}

function realStatusFetch(userId: string | null = VISITOR) {
  return vi.fn((input: unknown, init?: RequestInit) => {
    const request = new NextRequest(new URL(String(input), "http://localhost"), {
      ...init, signal: init?.signal ?? undefined,
    });
    // Model the browser cookie jar: Happy DOM strips forbidden Cookie headers
    // supplied through RequestInit, while NextRequest exposes the real jar API.
    if (userId) request.cookies.set("jfp_uid", createUserIdCookieValue(userId));
    return GET(request);
  });
}

describe("visitor restriction details", () => {
  it("loads the signed visitor's real status, ignores page query identities, and links to only that action's localized appeal", async () => {
    const action = await createModerationAction({
      userId: VISITOR, actionType: "suspension", reason: "spam", performedBy: "admin", durationDays: 2,
      internalNotes: "Secret staff investigation", details: "Private decision context",
    });
    window.history.replaceState(null, "", "/es/suspended?userId=someone-else&actionId=forged-action&reason=forged-reason");
    const fetcher = realStatusFetch();
    vi.stubGlobal("fetch", fetcher);
    renderStatus();
    expect(await screen.findByRole("heading", { name: "Community contributions suspended" })).toBeInTheDocument();
    expect(screen.getByText("Spam or misleading content")).toBeInTheDocument();
    expect(screen.queryByText(/Secret staff|Private decision context|forged-reason/)).not.toBeInTheDocument();
    const appeal = screen.getByRole("link", { name: "Request a review" });
    const url = new URL(appeal.getAttribute("href")!, "http://localhost");
    expect(url.pathname).toBe("/es/appeals/new");
    expect([...url.searchParams.entries()]).toEqual([["actionId", action.id]]);
    expect(screen.getByRole("link", { name: "Browse prompts" })).toHaveAttribute("href", "/es");
    expect(fetcher).toHaveBeenCalledWith("/api/moderation/status", expect.objectContaining({ cache: "no-store" }));

    await reverseModerationAction({ actionId: action.id, reversedBy: "admin", reason: "Review completed." });
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByRole("heading", { name: "Community contributions available" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Request a review" })).not.toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("offers a retry on an unavailable API instead of guessing an active status", async () => {
    const actual = realStatusFetch();
    let fail = true;
    const fetcher = vi.fn((input: unknown, init?: RequestInit) => {
      if (fail) {
        fail = false;
        return Promise.resolve(Response.json({ code: "moderation_unavailable" }, { status: 503 }));
      }
      return actual(input, init);
    });
    vi.stubGlobal("fetch", fetcher);
    renderStatus();
    expect(await screen.findByRole("heading", { name: "Community status unavailable" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("We could not check your community status");
    expect(screen.queryByText(/There is no active restriction/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Contact support" })).toHaveAttribute("href", "/es/contact");
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByRole("heading", { name: "Community contributions available" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not accept a restriction or visitor identifier from the page URL without a signed cookie", async () => {
    await createModerationAction({ userId: VISITOR, actionType: "ban", reason: "spam", performedBy: "admin" });
    window.history.replaceState(null, "", "/es/suspended?userId=" + VISITOR + "&status=banned");
    const fetcher = realStatusFetch(null);
    vi.stubGlobal("fetch", fetcher);
    renderStatus();
    expect(await screen.findByRole("heading", { name: "Community contributions available" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Request a review" })).not.toBeInTheDocument();
    expect(fetcher.mock.calls[0][0]).toBe("/api/moderation/status");
  });

  it("shows permanent restrictions from the real API with a review path and continued browsing", async () => {
    const action = await createModerationAction({ userId: VISITOR, actionType: "ban", reason: "harassment", performedBy: "admin" });
    vi.stubGlobal("fetch", realStatusFetch());
    renderStatus();
    expect(await screen.findByRole("heading", { name: "Community contributions banned" })).toBeInTheDocument();
    expect(screen.getByText("Harassment or abuse")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Request a review" })).toHaveAttribute("href", "/es/appeals/new?actionId=" + action.id);
    expect(screen.getByText(/continue browsing prompts/)).toBeInTheDocument();
  });

  it.each([
    { allowed: true, status: { status: "banned", actionId: "not-trusted" } },
    { allowed: false, status: { status: "suspended", endsAt: "not-a-date", actionId: "not-trusted" } },
  ])("rejects inconsistent or malformed status data rather than displaying it: %j", async payload => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)));
    renderStatus();
    expect(await screen.findByRole("heading", { name: "Community status unavailable" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Request a review" })).not.toBeInTheDocument();
    expect(screen.queryByText("Decision reference: not-trusted")).not.toBeInTheDocument();
  });
});

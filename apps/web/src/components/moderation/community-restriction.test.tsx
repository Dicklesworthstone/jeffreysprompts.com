import type { ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewList } from "@/components/reviews/ReviewList";
import { ReviewCard } from "@/components/reviews/ReviewCard";
import { ShareDialog } from "@/components/sharing/ShareDialog";
import { ToastProvider } from "@/components/ui/toast";
import { FeatureCommentForm } from "@/app/[locale]/roadmap/[id]/FeatureCommentForm";
import { FeatureVotePanel } from "@/app/[locale]/roadmap/[id]/FeatureVotePanel";
import { FeatureSubmitForm } from "@/app/[locale]/roadmap/submit/FeatureSubmitForm";
import { fixtures } from "@/test-utils/fetch-fixtures";

vi.unmock("next-intl");

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));

const MESSAGE = "Community contributions from this visitor are suspended.";
const LINK_LABEL = "Ver detalles de la restricción";

function denied() {
  return Response.json({
    error: MESSAGE, message: MESSAGE, code: "moderation_restricted",
    status: "suspended", actionId: "restriction-id", redirectTo: "/suspended",
  }, { status: 403 });
}

function renderLocalized(children: ReactNode, locale = "es") {
  return render(
    <NextIntlClientProvider locale={locale} messages={{}} timeZone="UTC">
      <ToastProvider>{children}</ToastProvider>
    </NextIntlClientProvider>
  );
}

async function expectDetailsLink() {
  const link = await screen.findByRole("link", { name: LINK_LABEL });
  expect(link).toHaveAttribute("href", "/es/suspended");
  return link;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a blocked contribution has a path to restriction details", () => {
  it("surfaces real review-hook errors, keeps the draft, and removes the link for unrelated failures", async () => {
    let attempts = 0;
    const persist = vi.fn((_input: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return Promise.resolve(Response.json(fixtures.reviewsEmptyResponse));
      attempts++;
      if (attempts === 1) return Promise.resolve(denied());
      return Promise.resolve(Response.json({
        error: "Reviews are temporarily unavailable.", code: "moderation_unavailable",
      }, { status: 503 }));
    });
    vi.stubGlobal("fetch", persist);
    renderLocalized(<ReviewList contentType="prompt" contentId="idea-wizard" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Write a review" })[0]);
    const rating = screen.getByRole("button", { name: "Recommend this prompt" });
    await waitFor(() => expect(rating).not.toBeDisabled());
    fireEvent.click(rating);
    const field = screen.getByLabelText("Your review");
    fireEvent.change(field, { target: { value: "Keep this draft while I review the restriction." } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await expectDetailsLink();
    expect(screen.getByRole("alert")).toHaveTextContent(MESSAGE);
    expect(field).toHaveValue("Keep this draft while I review the restriction.");
    expect(persist).toHaveBeenCalledTimes(2);
    expect(router.push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(await screen.findByText("Reviews are temporarily unavailable.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: LINK_LABEL })).not.toBeInTheDocument();
    expect(field).toHaveValue("Keep this draft while I review the restriction.");
  });

  it("shows review vote denials without changing the displayed vote", async () => {
    const persist = vi.fn((_input: unknown, init?: RequestInit) => Promise.resolve(
      init?.method === "POST" ? denied() : Response.json(fixtures.voteNullResponse)
    ));
    vi.stubGlobal("fetch", persist);
    renderLocalized(<ReviewCard review={fixtures.review} />);
    const button = screen.getByRole("button", { name: /^Helpful/ });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    await expectDetailsLink();
    expect(screen.getByRole("alert")).toHaveTextContent(MESSAGE);
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("shows a review reporter the public denial and details link instead of a generic retry message", async () => {
    const persist = vi.fn((_input: unknown, init?: RequestInit) => Promise.resolve(
      init?.method === "POST" ? denied() : Response.json(fixtures.voteNullResponse)
    ));
    vi.stubGlobal("fetch", persist);
    renderLocalized(<ReviewCard review={fixtures.review} />);
    fireEvent.click(screen.getByRole("button", { name: "Report review" }));
    await expectDetailsLink();
    expect(screen.getByRole("alert")).toHaveTextContent(MESSAGE);
    expect(screen.queryByText(/Thank you for your report/)).not.toBeInTheDocument();
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("preserves a blocked roadmap comment and does not refresh or navigate away", async () => {
    const persist = vi.fn().mockImplementation(() => Promise.resolve(denied()));
    vi.stubGlobal("fetch", persist);
    renderLocalized(<FeatureCommentForm featureId="feat-002" />);
    const field = screen.getByLabelText("Add a comment");
    fireEvent.change(field, { target: { value: "Keep this feature discussion draft." } });
    fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
    await expectDetailsLink();
    expect(field).toHaveValue("Keep this feature discussion draft.");
    expect(screen.getByRole("status")).toHaveTextContent(MESSAGE);
    expect(router.refresh).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
  });

  it("keeps the roadmap vote count and exposes a persistent link after the denial toast", async () => {
    const persist = vi.fn().mockImplementation(() => Promise.resolve(denied()));
    vi.stubGlobal("fetch", persist);
    renderLocalized(<FeatureVotePanel featureId="feat-002" initialVoteCount={42} initialHasVoted={false} />);
    const button = screen.getByRole("button", { name: "Vote for this feature" });
    fireEvent.click(button);
    await expectDetailsLink();
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(persist).toHaveBeenCalledOnce();
  });

  it("retains a blocked feature request and places the details link beside its error", async () => {
    const persist = vi.fn().mockImplementation(() => Promise.resolve(denied()));
    vi.stubGlobal("fetch", persist);
    renderLocalized(<FeatureSubmitForm locale="es" />);
    const title = screen.getByLabelText(/Feature Title/);
    const description = screen.getByLabelText(/Description/);
    fireEvent.change(title, { target: { value: "A useful feature request" } });
    fireEvent.change(description, { target: { value: "This description explains a useful improvement in enough detail." } });
    fireEvent.click(screen.getByRole("button", { name: "Submit Feature Request" }));
    await expectDetailsLink();
    expect(screen.getByRole("alert")).toHaveTextContent(MESSAGE);
    expect(title).toHaveValue("A useful feature request");
    expect(description).toHaveValue("This description explains a useful improvement in enough detail.");
    expect(router.push).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
  });

  it("keeps a blocked share dialog open with a keyboard-accessible details link", async () => {
    const persist = vi.fn().mockImplementation(() => Promise.resolve(denied()));
    const created = vi.fn();
    const changed = vi.fn();
    vi.stubGlobal("fetch", persist);
    renderLocalized(<ShareDialog open onOpenChange={changed} contentType="prompt" contentId="idea-wizard"
      contentTitle="The Idea Wizard" onShareCreated={created} />);
    fireEvent.click(screen.getByRole("button", { name: "Create Share Link" }));
    const link = await expectDetailsLink();
    link.focus();
    expect(link).toHaveFocus();
    expect(screen.getByRole("dialog")).toHaveTextContent(MESSAGE);
    expect(created).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
  });
});

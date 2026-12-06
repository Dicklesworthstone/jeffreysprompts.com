import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import AdminAppealsPage from "./page";
import { GET } from "@/app/api/admin/appeals/route";
import { PATCH } from "@/app/api/admin/appeals/[id]/route";
import { createModerationRepository, enforceUserAccess } from "@/lib/moderation/action-repository";
import { createAppealRepository, createAppeal, getAppeal } from "@/lib/moderation/appeal-repository";
import type { ModerationAppeal } from "@/lib/moderation/appeal-store";
import type { ModerationAction } from "@/lib/moderation/action-store";

const { toastError, toastSuccess } = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ error: toastError, success: toastSuccess }) }));

const token = "private-appeals-admin-test-token";
const storageKey = "jfp_admin_token_v1";
const visitor = "visitor-under-review";
let appeal: ModerationAppeal;
let transport: ReturnType<typeof vi.fn>;

async function routeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "http://localhost");
  const request = new NextRequest(url, {
    method: init?.method ?? "GET", headers: init?.headers, body: init?.body,
  });
  if (url.pathname === "/api/admin/appeals") return GET(request);
  if (url.pathname.startsWith("/api/admin/appeals/")) {
    return PATCH(request, { params: Promise.resolve({ id: decodeURIComponent(url.pathname.split("/").at(-1)!) }) });
  }
  throw new Error("Unexpected request: " + url.pathname);
}

beforeEach(async () => {
  window.sessionStorage.clear();
  const globals = globalThis as unknown as Record<string, unknown>;
  delete globals.__jfp_moderation_action_store__;
  delete globals.__jfp_moderation_appeal_store__;
  delete globals.__jfp_moderation_appeal_repository__;
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.stubEnv("JFP_ADMIN_TOKEN", token);
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", undefined);
  const action = await createModerationRepository({}).create({
    userId: visitor, actionType: "ban", reason: "spam", performedBy: "admin",
  });
  const result = await createAppeal({
    actionId: action.id, actionCreatedAt: action.createdAt, userId: visitor,
    userEmail: "visitor@example.com", explanation: "Please reconsider my submission in its original context and review the information I provided.",
  });
  appeal = result;
  transport = vi.fn(routeFetch);
  vi.stubGlobal("fetch", transport);
  toastError.mockClear();
  toastSuccess.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("authenticated appeal review", () => {
  it("uses the stored administrator credential to load and actually reverse the appealed restriction", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminAppealsPage />);
    await screen.findByText("Appeal from visitor@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.change(screen.getByPlaceholderText("Explain your decision to the user..."), {
      target: { value: "The additional context resolves this concern." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve Appeal" }));
    await screen.findByText("No appeals to review");
    expect((await getAppeal(appeal.id))?.status).toBe("approved");
    expect((await enforceUserAccess(visitor)).allowed).toBe(true);
    expect(transport.mock.calls.every(([, init]) => new Headers(init?.headers).get("x-jfp-admin-token") === token)).toBe(true);
    expect(toastSuccess).toHaveBeenCalledWith("Appeal updated", "Appeal approved (action reversed)");
  });

  it("keeps approval separate from the optional reversal and lets the checkbox be changed again", async () => {
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminAppealsPage />);
    await screen.findByText("Appeal from visitor@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const checkbox = screen.getByRole("checkbox", { name: "Reverse the original moderation action (lift suspension/ban)" });
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).toBeInTheDocument();
    expect(checkbox).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Approve Appeal" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny Appeal" })).not.toBeInTheDocument();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    fireEvent.change(screen.getByPlaceholderText("Explain your decision to the user..."), {
      target: { value: "Appeal accepted; the visitor restriction remains pending a separate review." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve Appeal" }));
    await screen.findByText("No appeals to review");
    expect((await getAppeal(appeal.id))?.status).toBe("approved");
    expect((await enforceUserAccess(visitor)).allowed).toBe(false);
    expect(toastSuccess).toHaveBeenCalledWith("Appeal updated", "Appeal approved");
  });

  it("applies complete tokens explicitly and clears private queue data when the token is cleared", async () => {
    render(<AdminAppealsPage />);
    await screen.findByText("Enter a valid administrator token above to load appeals.");
    const reads = transport.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: "  " + token + "  " } });
    expect(transport).toHaveBeenCalledTimes(reads);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    await screen.findByText("Appeal from visitor@example.com");
    expect(window.sessionStorage.getItem(storageKey)).toBe(token);
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token above to load appeals.");
    expect(screen.queryByText("Appeal from visitor@example.com")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
  });

  it("derives approval availability from server permissions while allowing a moderator to deny an appeal", async () => {
    vi.stubEnv("JFP_ADMIN_ROLE", "moderator");
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminAppealsPage />);
    await screen.findByText("Appeal from visitor@example.com");
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    fireEvent.change(screen.getByPlaceholderText("Explain your decision to the user..."), {
      target: { value: "The original restriction remains appropriate." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Deny Appeal" }));
    await screen.findByText("No appeals to review");
    expect((await getAppeal(appeal.id))?.status).toBe("denied");
    expect((await enforceUserAccess(visitor)).allowed).toBe(false);
  });

  it("offers a saved approval after an incomplete reversal and resumes it without the old form", async () => {
    window.sessionStorage.setItem(storageKey, token);
    const state = (globalThis as unknown as {
      __jfp_moderation_action_store__: { actions: Map<string, ModerationAction> };
    }).__jfp_moderation_action_store__;
    const originalAction = state.actions.get(appeal.actionId)!;
    state.actions.delete(appeal.actionId);
    const first = render(<AdminAppealsPage />);
    await screen.findByText("Appeal from visitor@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.change(screen.getByPlaceholderText("Explain your decision to the user..."), {
      target: { value: "The original saved review response." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve Appeal" }));
    await screen.findByRole("button", { name: "Resume approval" });
    expect((await getAppeal(appeal.id))?.approvalPending).toBe(true);
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
    first.unmount();

    state.actions.set(appeal.actionId, originalAction);
    vi.stubEnv("JFP_ADMIN_ROLE", "super_admin");
    render(<AdminAppealsPage />);
    const resume = await screen.findByRole("button", { name: "Resume approval" });
    fireEvent.click(resume);
    await screen.findByText("No appeals to review");
    const stored = await getAppeal(appeal.id);
    expect(stored).toMatchObject({
      status: "approved", approvalPending: false, reviewedBy: "admin",
      adminResponse: "The original saved review response.",
    });
    expect((await enforceUserAccess(visitor)).allowed).toBe(true);
    const patches = transport.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patches.at(-1)?.[1].body))).toEqual({ resumeApproval: true });
  });

  it("paginates open appeals and returns to the last page after its final decision", async () => {
    const repository = createAppealRepository({});
    const actions = createModerationRepository({});
    for (let index = 0; index < 20; index++) {
      const action = await actions.create({
        userId: "queue-visitor-" + index, actionType: "ban", reason: "spam", performedBy: "admin",
      });
      await repository.create({
        actionId: action.id, userId: action.userId, userEmail: "queue-" + index + "@example.com",
        explanation: "Please review the original context of this contribution before reaching a final moderation decision.",
      });
    }
    const last = (await repository.query({ status: "open", page: 2, limit: 20 })).appeals[0];
    window.sessionStorage.setItem(storageKey, token);
    render(<AdminAppealsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Next appeals" }));
    await screen.findByText("Appeal from " + last.userEmail);
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    fireEvent.change(screen.getByPlaceholderText("Explain your decision to the user..."), {
      target: { value: "The original decision is upheld." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Deny Appeal" }));
    await waitFor(() => {
      const reads = transport.mock.calls.filter(([, init]) => !init?.method);
      expect(new URL(String(reads.at(-1)?.[0]), "http://localhost").searchParams.get("page")).toBe("1");
    });
    expect((await getAppeal(last.id))?.status).toBe("denied");
    expect((await repository.query({ status: "open" })).pagination.total).toBe(20);
  });

  it("discards a delayed private response from a previous token session", async () => {
    window.sessionStorage.setItem(storageKey, token);
    let release: (() => void) | undefined;
    transport.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await routeFetch(input, init);
      if (new Headers(init?.headers).get("x-jfp-admin-token") === token) {
        return await new Promise<Response>(resolve => { release = () => resolve(response); });
      }
      return response;
    });
    render(<AdminAppealsPage />);
    await waitFor(() => expect(release).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    await screen.findByText("Enter a valid administrator token above to load appeals.");
    await act(async () => { release!(); });
    expect(screen.queryByText("Appeal from visitor@example.com")).not.toBeInTheDocument();
  });
});

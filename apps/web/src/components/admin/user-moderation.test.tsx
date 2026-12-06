import { NextIntlClientProvider } from "next-intl";
import { NextRequest } from "next/server";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserModeration } from "./user-moderation";
import { GET, POST } from "@/app/api/admin/moderation/users/[id]/route";
import { createModerationAction, getUserModerationState } from "@/lib/moderation/action-repository";

vi.unmock("next-intl");
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const VISITOR = "admin-ui-visitor";
const TOKEN = "private-admin-ui-test-token";
const STORAGE_KEY = "jfp_admin_token_v1";
const PRIVATE_NOTE = "Private investigation visible only after authorization.";

function clearActions() {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_moderation_action_store__;
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.stubEnv("JFP_ADMIN_TOKEN", TOKEN);
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", undefined);
  window.sessionStorage.clear();
  clearActions();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  router.push.mockClear();
  window.sessionStorage.clear();
  clearActions();
});

function renderAdmin(userId: string | undefined = VISITOR) {
  return render(<NextIntlClientProvider locale="es" messages={{}} timeZone="UTC">
    <UserModeration userId={userId} />
  </NextIntlClientProvider>);
}

// Bridge the browser transport to the actual authorization and moderation API.
// Only network delivery is controllable; repository and permission logic are real.
async function dispatch(input: unknown, init: RequestInit = {}) {
  const url = new URL(String(input), "http://localhost");
  const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
  const method = init.method ?? "GET";
  const request = new NextRequest(url, {
    method, headers: init.headers,
    ...(typeof init.body === "string" ? { body: init.body } : {}),
  });
  return (method === "POST" ? POST : GET)(request, { params: Promise.resolve({ id }) });
}

async function seedPrivateHistory(userId = VISITOR) {
  return createModerationAction({
    userId, actionType: "warning", reason: "spam", performedBy: "admin",
    details: "Decision context.", internalNotes: PRIVATE_NOTE,
  });
}

describe("administrator moderation interactions", () => {
  it("looks up an exact visitor in the current locale without fetching a made-up profile", async () => {
    const fetcher = vi.fn(dispatch);
    vi.stubGlobal("fetch", fetcher);
    render(<NextIntlClientProvider locale="es" messages={{}} timeZone="UTC"><UserModeration /></NextIntlClientProvider>);
    fireEvent.change(screen.getByLabelText("Visitor ID"), { target: { value: "  visitor/with space  " } });
    fireEvent.click(screen.getByRole("button", { name: "Inspect visitor" }));
    expect(router.push).toHaveBeenCalledWith("/es/admin/users/visitor%2Fwith%20space/moderate");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires the real token for private history and clears access without leaking it into URLs", async () => {
    await seedPrivateHistory();
    const fetcher = vi.fn(dispatch);
    vi.stubGlobal("fetch", fetcher);
    renderAdmin();
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a valid administrator token");
    expect(screen.queryByText(PRIVATE_NOTE)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Admin token"), { target: { value: "  " + TOKEN + "  " } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Apply token" }));
    expect(await screen.findByText(PRIVATE_NOTE)).toBeInTheDocument();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(TOKEN);
    expect(fetcher.mock.calls[1][1]).toMatchObject({ headers: { "x-jfp-admin-token": TOKEN }, cache: "no-store" });
    expect(fetcher.mock.calls.every(([path]) => String(path) === "/api/admin/moderation/users/" + VISITOR)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    expect(screen.queryByText(PRIVATE_NOTE)).not.toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a valid administrator token");
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(screen.getByLabelText("Admin token")).toHaveValue("");
  });

  it("discards an authorized response that arrives after access has been cleared", async () => {
    await seedPrivateHistory();
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    let oldResponse: Promise<Response> | undefined;
    const fetcher = vi.fn((input: unknown, init?: RequestInit) => {
      if (new Headers(init?.headers).get("x-jfp-admin-token") === TOKEN) {
        oldResponse = dispatch(input, init);
        return pending;
      }
      return dispatch(input, init);
    });
    vi.stubGlobal("fetch", fetcher);
    renderAdmin();
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a valid administrator token");
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => { release(await oldResponse!); });
    expect(screen.queryByText(PRIVATE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Current status" })).not.toBeInTheDocument();
  });

  it("persists a temporary suspension and reverses that exact action through the real API", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    const fetcher = vi.fn(dispatch);
    vi.stubGlobal("fetch", fetcher);
    renderAdmin();
    await screen.findByRole("button", { name: "Apply warning" });
    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "suspension" } });
    fireEvent.change(screen.getByLabelText("Duration in days"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Decision details"), { target: { value: "  Repeated disruptive comments.  " } });
    fireEvent.change(screen.getByLabelText("Internal staff notes"), { target: { value: "  " + PRIVATE_NOTE + "  " } });
    fireEvent.click(screen.getByRole("button", { name: "Apply temporary suspension" }));
    expect(await screen.findByText("Moderation action saved.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Temporary Suspension" })).toBeInTheDocument();
    const saved = await getUserModerationState(VISITOR);
    expect(saved.status.status).toBe("suspended");
    expect(saved.actions).toHaveLength(1);
    const action = saved.actions[0];
    expect(Date.parse(action.endsAt!) - Date.parse(action.createdAt)).toBe(2 * 86_400_000);
    expect(action).toMatchObject({ performedBy: "admin", details: "Repeated disruptive comments.", internalNotes: PRIVATE_NOTE });
    expect(screen.getByLabelText("Decision details")).toHaveValue("");

    const createCall = fetcher.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(createCall?.[1]?.body))).toEqual({
      actionType: "suspension", reason: "spam", durationDays: 2,
      details: "Repeated disruptive comments.", internalNotes: PRIVATE_NOTE,
    });
    fireEvent.click(screen.getByRole("button", { name: "Reverse action" }));
    fireEvent.change(screen.getByLabelText("Reason for reversal"), { target: { value: "  Review completed.  " } });
    fireEvent.click(screen.getByRole("button", { name: "Reverse this action" }));
    expect(await screen.findByText("Action reversed. Any other active restrictions remain in effect.")).toBeInTheDocument();
    expect(screen.getByText("Reversed", { exact: true })).toBeInTheDocument();
    const reversed = await getUserModerationState(VISITOR);
    expect(reversed.status.status).toBe("active");
    expect(reversed.actions[0]).toMatchObject({ id: action.id, reversedBy: "admin", reversalReason: "Review completed." });
  });

  it("lets a support role inspect history without offering mutation controls", async () => {
    await seedPrivateHistory();
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    vi.stubEnv("JFP_ADMIN_ROLE", "support");
    const fetcher = vi.fn(dispatch);
    vi.stubGlobal("fetch", fetcher);
    renderAdmin();
    expect(await screen.findByText(PRIVATE_NOTE)).toBeInTheDocument();
    expect(screen.getByText(/Your role can inspect this history/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Apply warning/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reverse action" })).not.toBeInTheDocument();
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  });

  it("requires a history refresh after a saved mutation loses its response, preventing a duplicate decision", async () => {
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
      const response = await dispatch(input, init);
      if (init?.method === "POST") throw new TypeError("Connection closed after the write committed");
      return response;
    });
    vi.stubGlobal("fetch", fetcher);
    renderAdmin();
    const apply = await screen.findByRole("button", { name: "Apply warning" });
    fireEvent.click(apply);
    expect(await screen.findByRole("alert")).toHaveTextContent("Refresh the history before trying again");
    expect(apply).toBeDisabled();
    expect((await getUserModerationState(VISITOR)).actions).toHaveLength(1);
    fireEvent.submit(apply.closest("form")!);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    expect(await screen.findByRole("heading", { name: "Decision history (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply warning" })).not.toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("refuses a valid private snapshot for a different visitor", async () => {
    await seedPrivateHistory("other-visitor");
    window.sessionStorage.setItem(STORAGE_KEY, TOKEN);
    vi.stubGlobal("fetch", vi.fn((_input: unknown, init?: RequestInit) => dispatch("/api/admin/moderation/users/other-visitor", init)));
    renderAdmin();
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load moderation");
    expect(screen.queryByText(PRIVATE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply warning" })).not.toBeInTheDocument();
  });
});

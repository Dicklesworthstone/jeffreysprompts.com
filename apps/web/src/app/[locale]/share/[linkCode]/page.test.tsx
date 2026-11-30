import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { RegistryProvider } from "@/contexts/registry-context";
import SharePage from "./page";

const mockPush = vi.fn();
const mockSuccess = vi.fn();
const mockError = vi.fn();
const mockCopy = vi.fn();
const mockParams = { locale: "es", linkCode: "abc123" };

vi.mock("next/navigation", () => ({
  useParams: () => mockParams,
  useRouter: () => ({
    push: mockPush,
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...rest
  }: {
    children: ReactNode;
    href: string;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("framer-motion", () => ({
  motion: { div: (props: Record<string, unknown>) => <div {...props} /> },
}));

vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: mockSuccess, error: mockError }),
}));

vi.mock("@/components/history/HistoryTracker", () => ({
  HistoryTracker: () => null,
}));

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => mockCopy(...args),
}));

const freshPrompt: Prompt = {
  ...prompts[0], id: "new-shared-prompt", title: "New Shared Prompt",
  content: "Current catalog instructions, including {{PROJECT}}.",
};

function catalogResponse(members: Prompt[]) {
  return Response.json({
    schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
    prompts: members, meta: { promptCount: members.length },
  });
}

function shareResponse(content: Prompt | Bundle | Workflow, contentType: "prompt" | "bundle" | "workflow", code = "abc123") {
  return Response.json({
    link: { code, contentType, contentId: content.id, viewCount: 1, expiresAt: null, createdAt: "2026-01-01T00:00:00.000Z" },
    content,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("SharePage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParams.linkCode = "abc123";
    mockCopy.mockResolvedValue({ success: true });
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("routes missing share links back to the active locale home page", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<SharePage />);

    await waitFor(() => {
      expect(screen.getByText("Share Link Not Found")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Go to Homepage" }));
    expect(mockPush).toHaveBeenCalledWith("/es");
  });

  it("uses the active locale for the password screen home link", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ requiresPassword: true }),
    });
    vi.stubGlobal("fetch", mockFetch);

    render(<SharePage />);

    await waitFor(() => {
      expect(screen.getByText("Password Protected")).toBeInTheDocument();
    });

    expect(screen.getByRole("link", { name: "Explore other prompts" })).toHaveAttribute(
      "href",
      "/es"
    );
  });

  it("copies a complete bundle from the live catalog with its workflow guidance", async () => {
    const bundle = { ...bundles[0], id: "live-share-bundle", title: "Live Share Bundle", promptIds: [freshPrompt.id], workflow: "Review first, then implement the findings." };
    const fetch = vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([freshPrompt]) : shareResponse(bundle, "bundle"));
    vi.stubGlobal("fetch", fetch);
    render(<RegistryProvider><SharePage /></RegistryProvider>);

    await waitFor(() => expect(screen.getByText(freshPrompt.content, { exact: false })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Copy Bundle" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const markdown = mockCopy.mock.calls[0][0] as string;
    expect(markdown).toContain(freshPrompt.content);
    expect(markdown).toContain(bundle.workflow);
    expect(markdown).toContain(bundle.description);
    expect(markdown).toContain(`**Version:** ${bundle.version}`);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("copies refreshed workflow revisions in order with repeated steps and notes", async () => {
    const updated = { ...prompts[0], title: "Revised shared prompt", content: "The latest revision from the live catalog." };
    const workflow: Workflow = {
      id: "live-shared-workflow", title: "Live Shared Workflow", description: "Three ordered steps", whenToUse: [],
      steps: [
        { id: "first", promptId: updated.id, note: "Start with the current revision" },
        { id: "second", promptId: freshPrompt.id, note: "Apply the first findings" },
        { id: "third", promptId: updated.id, note: "Repeat to confirm" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([updated, freshPrompt]) : shareResponse(workflow, "workflow")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy Workflow" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Copy Workflow" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const markdown = mockCopy.mock.calls[0][0] as string;
    expect(markdown).toContain("### Step 1: Revised shared prompt");
    expect(markdown).toContain("### Step 2: New Shared Prompt");
    expect(markdown).toContain("### Step 3: Revised shared prompt");
    expect(markdown.split(updated.content)).toHaveLength(3);
    expect(markdown).toContain("Apply the first findings");
    expect(markdown).not.toContain(prompts[0].content);
  });

  it("does not resurrect removed bundle members from the embedded registry", async () => {
    const bundle = { ...bundles[0], promptIds: [prompts[0].id, freshPrompt.id] };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([freshPrompt]) : shareResponse(bundle, "bundle")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(`Unavailable: ${prompts[0].id}`));
    expect(screen.getByRole("button", { name: "Copy Bundle" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy" })).toBeDisabled();
    expect(screen.queryByText(prompts[0].content, { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByText(freshPrompt.content, { exact: false })).not.toBeInTheDocument();
    expect(mockCopy).not.toHaveBeenCalled();
  });

  it("authorizes protected workflows before showing them and refuses missing members", async () => {
    const workflow: Workflow = {
      id: "protected-workflow", title: "Protected Workflow", description: "Private link metadata", whenToUse: [],
      steps: [{ id: "first", promptId: prompts[0].id, note: "Protected handoff note" }],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/prompts") return catalogResponse([]);
      if (url.endsWith("/verify")) return shareResponse(workflow, "workflow");
      return Response.json({ requiresPassword: true }, { status: 401 });
    }));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    await waitFor(() => expect(screen.getByText("Password Protected")).toBeInTheDocument());
    expect(screen.queryByText(workflow.title)).not.toBeInTheDocument();
    expect(screen.queryByText(prompts[0].content, { exact: false })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: workflow.title })).toBeInTheDocument());
    expect(screen.getByRole("status")).toHaveTextContent(`Unavailable: ${prompts[0].id}`);
    expect(screen.getByRole("button", { name: "Copy Workflow" })).toBeDisabled();
    expect(screen.queryByText(prompts[0].content, { exact: false })).not.toBeInTheDocument();
  });

  it.each([404, 410])("keeps unavailable shared content hidden after a %s API response", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([freshPrompt]) : Response.json({ error: "Unavailable" }, { status })));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    await waitFor(() => expect(screen.getByRole("heading", {
      name: status === 404 ? "Share Link Not Found" : "Share Link Expired",
    })).toBeInTheDocument());
    expect(screen.queryByText(freshPrompt.content, { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Copy/ })).not.toBeInTheDocument();
  });

  it("discards a late authorized lookup after navigating to a protected link", async () => {
    const oldResponse = deferred<Response>();
    const fetch = vi.fn().mockImplementation((url: string) => url === "/api/share/abc123"
      ? oldResponse.promise : Promise.resolve(Response.json({ requiresPassword: true }, { status: 401 })));
    vi.stubGlobal("fetch", fetch);
    const { rerender } = render(<SharePage />);
    expect(fetch).toHaveBeenCalledOnce();
    mockParams.linkCode = "new-protected-link";
    rerender(<SharePage />);
    await waitFor(() => expect(screen.getByText("Password Protected")).toBeInTheDocument());
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);

    await act(async () => { oldResponse.resolve(shareResponse(freshPrompt, "prompt")); });
    expect(screen.getByText("Password Protected")).toBeInTheDocument();
    expect(screen.queryByText(freshPrompt.title)).not.toBeInTheDocument();
    expect(screen.queryByText(freshPrompt.content)).not.toBeInTheDocument();
  });

  it("clears the old password and discards late verification after navigating", async () => {
    const verification = deferred<Response>();
    const fetch = vi.fn().mockImplementation((url: string) => url.endsWith("/verify")
      ? verification.promise : Promise.resolve(Response.json({ requiresPassword: true }, { status: 401 })));
    vi.stubGlobal("fetch", fetch);
    const { rerender } = render(<SharePage />);
    await waitFor(() => expect(screen.getByText("Password Protected")).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    mockParams.linkCode = "new-protected-link";
    rerender(<SharePage />);
    await waitFor(() => expect(screen.getByPlaceholderText("Enter password")).toHaveValue(""));
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);

    await act(async () => { verification.resolve(shareResponse(freshPrompt, "prompt")); });
    expect(screen.getByText("Password Protected")).toBeInTheDocument();
    expect(screen.queryByText(freshPrompt.content)).not.toBeInTheDocument();
  });
});

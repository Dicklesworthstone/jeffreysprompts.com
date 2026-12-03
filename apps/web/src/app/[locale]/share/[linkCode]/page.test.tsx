import type { ReactElement, ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render as renderView, screen, fireEvent, waitFor } from "@testing-library/react";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles, type Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Workflow } from "@jeffreysprompts/core/prompts/workflows";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { RegistryProvider } from "@/contexts/registry-context";
import { BasketProvider } from "@/contexts/basket-context";
import type { SharedBundle, SharedCollection, SharedWorkflow } from "@/lib/share-links/share-content";
import { readWorkflowDefinition } from "@/lib/workflow-export";
import { trackHistoryView } from "@/lib/history/client";
import JSZip from "jszip";
import SharePage from "./page";

const mockPush = vi.fn();
const mockSuccess = vi.fn();
const mockError = vi.fn();
const mockCopy = vi.fn();
const mockParams = { locale: "es", linkCode: "abc123" };

vi.mock("next-intl", () => ({ useLocale: () => mockParams.locale }));

function render(view: ReactElement) {
  return renderView(view, { wrapper: BasketProvider });
}

vi.mock("@/components/workflow-builder", () => ({
  WorkflowBuilder: ({ initialWorkflow, draftStorageKey, additionalPrompts }: {
    initialWorkflow: Workflow;
    draftStorageKey: string;
    additionalPrompts: ReadonlyMap<string, Prompt>;
  }) => (
    <pre data-testid="shared-workflow-draft" data-storage-key={draftStorageKey}
      data-prompt-ids={JSON.stringify([...additionalPrompts.keys()])}>{JSON.stringify(initialWorkflow)}</pre>
  ),
}));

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
vi.mock("@/lib/history/client", () => ({ trackHistoryView: vi.fn() }));

vi.mock("@/lib/analytics", () => ({
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: (...args: unknown[]) => mockCopy(...args),
  copyTextPromiseToClipboard: async (value: Promise<string>) => mockCopy(await value),
}));

const freshPrompt: Prompt = {
  ...prompts[0], id: "new-shared-prompt", title: "New Shared Prompt",
  content: "Current catalog instructions, including {{PROJECT}}.",
};
const secondPrompt: Prompt = {
  ...prompts[1], id: "second-shared-prompt", title: "Second Shared Prompt",
  content: "Follow the first prompt with these current instructions.",
};
const sharedCollection: SharedCollection = {
  id: "shared-collection-id", title: "Review and build", description: "Two prompts to use in order",
  promptIds: [freshPrompt.id, secondPrompt.id],
  // The selection order is authoritative, even when the response records differ.
  prompts: [secondPrompt, freshPrompt],
};
const preparedPrompt: Prompt = {
  ...freshPrompt,
  content: "Review {{PROJECT}} in {{STYLE}} mode.",
  variables: [
    { name: "PROJECT", label: "Project", type: "text", required: true },
    { name: "STYLE", label: "Style", type: "select", options: ["brief", "full"], default: "brief" },
  ],
};
const sharedWorkflow: SharedWorkflow = {
  id: "team-review", title: "Team Review", description: "Review, implement, then review again",
  steps: [
    { id: "review", promptId: preparedPrompt.id, note: "Identify the first findings" },
    { id: "implement", promptId: secondPrompt.id, note: "Implement the findings" },
    { id: "verify", promptId: preparedPrompt.id, note: "Repeat the review after implementation" },
  ],
  whenToUse: ["Before publishing"],
  prompts: [secondPrompt, preparedPrompt],
};

function catalogResponse(members: Prompt[]) {
  return Response.json({
    schemaVersion: 1, version: "2.0.0", generatedAt: "2026-01-01T00:00:00.000Z",
    prompts: members, meta: { promptCount: members.length },
  });
}

function shareResponse(content: Prompt | Bundle | Workflow | SharedCollection, contentType: "prompt" | "bundle" | "workflow" | "collection", code = "abc123") {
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
    localStorage.clear();
    mockParams.linkCode = "abc123";
    mockCopy.mockResolvedValue({ success: true });
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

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

  it.each([false, true])("uses authorized bundle members instead of a different browser catalog (protected=%s)", async (protectedLink) => {
    const bundle: SharedBundle = {
      ...bundles[0], id: "authorized-bundle", title: "Authorized bundle",
      promptIds: [freshPrompt.id, secondPrompt.id, freshPrompt.id],
      workflow: "Return to the first prompt after implementing the findings.",
      whenToUse: ["Before sharing a release"], prompts: [secondPrompt, freshPrompt],
    };
    const stalePrompt = { ...freshPrompt, content: "Unrelated client catalog revision" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/prompts") return catalogResponse([stalePrompt]);
      if (protectedLink && !url.endsWith("/verify")) return Response.json({ requiresPassword: true }, { status: 401 });
      return shareResponse(bundle, "bundle");
    }));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    if (protectedLink) {
      await screen.findByText("Password Protected");
      expect(screen.queryByText(bundle.title)).not.toBeInTheDocument();
      fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "bundle-secret" } });
      fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    }
    const copy = await screen.findByRole("button", { name: "Copy Bundle" });
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(copy);
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const markdown = mockCopy.mock.calls[0][0] as string;
    expect(markdown).toContain(bundle.workflow);
    expect(markdown).toContain(`**Version:** ${bundle.version}`);
    expect(markdown).toContain(secondPrompt.content);
    expect(markdown.split(freshPrompt.content)).toHaveLength(3);
    expect(markdown).not.toContain(stalePrompt.content);
    fireEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    const draft = JSON.parse((await screen.findByTestId("shared-workflow-draft")).textContent!);
    expect(draft.steps.map((step: { promptId: string }) => step.promptId)).toEqual(bundle.promptIds);
    expect(draft.steps[0].note).toBe(bundle.workflow);
    expect(draft.whenToUse).toEqual(bundle.whenToUse);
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
    expect(screen.getByRole("button", { name: "Copy template" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add to Basket" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Template Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Template skills ZIP" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Customize workflow" })).toBeEnabled();
    expect(screen.queryByText(prompts[0].content, { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByText(freshPrompt.content, { exact: false })).not.toBeInTheDocument();
    expect(mockCopy).not.toHaveBeenCalled();
  });

  it("copies a named collection in selection order using the authorized response, even with an empty browser catalog", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([]) : shareResponse(sharedCollection, "collection")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);

    await waitFor(() => expect(screen.getByRole("button", { name: "Copy Collection" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Copy Collection" }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const markdown = mockCopy.mock.calls[0][0] as string;
    expect(markdown).toContain(`# ${sharedCollection.title}`);
    expect(markdown).toContain(freshPrompt.content);
    expect(markdown).toContain(secondPrompt.content);
    expect(markdown.indexOf(freshPrompt.content)).toBeLessThan(markdown.indexOf(secondPrompt.content));
    expect(markdown).not.toContain("undefined");
  });

  it("adds a collection to the real persistent basket without duplicates or replacing existing selections", async () => {
    localStorage.setItem("jfp-basket", JSON.stringify([prompts[0].id, freshPrompt.id]));
    vi.stubGlobal("fetch", vi.fn(async () => shareResponse(sharedCollection, "collection")));
    render(<SharePage />);

    await waitFor(() => expect(screen.getByRole("button", { name: "Add to Basket" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Add to Basket" }));
    fireEvent.click(screen.getByRole("button", { name: "Add to Basket" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem("jfp-basket")!))
      .toEqual([prompts[0].id, freshPrompt.id, secondPrompt.id]));
    expect(mockSuccess).toHaveBeenCalledWith("Added to basket", "1 prompt added");
  });

  it.each(["md", "skill"] as const)("downloads complete %s files from the shared response without requesting an export API", async (format) => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shared-export");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const fetch = vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([]) : shareResponse(sharedCollection, "collection"));
    vi.stubGlobal("fetch", fetch);
    render(<RegistryProvider><SharePage /></RegistryProvider>);

    const buttonName = format === "md" ? "Template Markdown" : "Template skills ZIP";
    await waitFor(() => expect(screen.getByRole("button", { name: buttonName })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: buttonName }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledOnce());
    const blob = createUrl.mock.calls[0][0] as Blob;
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const paths = sharedCollection.promptIds.map((id) => format === "md" ? `${id}.md` : `${id}/SKILL.md`);
    expect(Object.keys(zip.files).filter((path) => !zip.files[path].dir)).toEqual(paths);
    expect(await zip.file(paths[0])!.async("string")).toContain(freshPrompt.content);
    expect(await zip.file(paths[1])!.async("string")).toContain(secondPrompt.content);
    expect(downloads).toEqual([format === "md" ? "prompts.zip" : "skills.zip"]);
    expect(fetch.mock.calls.every(([url]) => url === "/api/prompts" || url === "/api/share/abc123")).toBe(true);
  });

  it("keeps collection identity and content hidden until successful password verification", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/verify")) {
        return JSON.parse(String(init?.body)).password === "secret"
          ? shareResponse(sharedCollection, "collection")
          : Response.json({ error: "Invalid password" }, { status: 401 });
      }
      return Response.json({ requiresPassword: true }, { status: 401 });
    });
    vi.stubGlobal("fetch", fetch);
    render(<SharePage />);
    await waitFor(() => expect(screen.getByText("Password Protected")).toBeInTheDocument());
    expect(screen.queryByText(sharedCollection.title)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to Basket" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    await waitFor(() => expect(screen.getByText("Incorrect password")).toBeInTheDocument());
    expect(screen.queryByText(freshPrompt.content, { exact: false })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: sharedCollection.title })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Copy Collection" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Template skills ZIP" })).toBeEnabled();
  });

  it("adds every unique workflow prompt to the persisted basket without replacing existing selections", async () => {
    window.localStorage.setItem("jfp-basket", JSON.stringify(["existing-selection"]));
    const workflow: Workflow = {
      id: "shared-review", title: "Shared review", description: "Review twice", whenToUse: [],
      steps: [
        { id: "first", promptId: prompts[0].id, note: "Review" },
        { id: "second", promptId: freshPrompt.id, note: "Improve" },
        { id: "third", promptId: prompts[0].id, note: "Review again" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([prompts[0], freshPrompt]) : shareResponse(workflow, "workflow")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    const button = await screen.findByRole("button", { name: "Add to Basket" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem("jfp-basket")!))
      .toEqual(["existing-selection", prompts[0].id, freshPrompt.id]));
    expect(mockSuccess).toHaveBeenCalledWith("Added to basket", "2 prompts added");
  });

  it("creates an isolated editable workflow with the shared step order, repeated prompts, notes and usage guidance", async () => {
    const workflow: Workflow = {
      id: "shared-review", title: "Shared review", description: "Review twice", whenToUse: ["Before release"],
      steps: [
        { id: "first", promptId: prompts[0].id, note: "Review" },
        { id: "second", promptId: freshPrompt.id, note: "Improve" },
        { id: "third", promptId: prompts[0].id, note: "Review again" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([prompts[0], freshPrompt]) : shareResponse(workflow, "workflow")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    const button = await screen.findByRole("button", { name: "Customize workflow" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    const draft = await screen.findByTestId("shared-workflow-draft");
    expect(draft).toHaveAttribute("data-storage-key", "jfp-workflow-draft:shared:abc123");
    expect(JSON.parse(draft.textContent!)).toEqual({ ...workflow, id: "shared-shared-review", title: "My Shared review" });
    expect(workflow.title).toBe("Shared review");
    expect(screen.getByRole("button", { name: "Hide workflow editor" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Hide workflow editor" }));
    expect(screen.getByTestId("shared-workflow-draft")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    expect(screen.getByTestId("shared-workflow-draft")).toBe(draft);
  });

  it("downloads a complete bundle locally with its metadata and workflow guidance", async () => {
    const bundle = { ...bundles[0], id: "shared-download", promptIds: [prompts[0].id, freshPrompt.id], workflow: "Use both prompts in order." };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([prompts[0], freshPrompt]) : shareResponse(bundle, "bundle")));
    const downloads: Blob[] = [];
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(blob: Blob) { downloads.push(blob); return "blob:shared-download"; }
      static revokeObjectURL(url: string) { revoke(url); }
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("shared-download.md");
      expect(this.href).toBe("blob:shared-download");
    });
    const fetch = vi.mocked(globalThis.fetch);
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    const button = await screen.findByRole("button", { name: "Template Markdown" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const markdown = await downloads[0].text();
    expect(markdown).toContain(prompts[0].content);
    expect(markdown).toContain(freshPrompt.content);
    expect(markdown).toContain(bundle.workflow);
    expect(markdown).toContain(bundle.description);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(document.querySelector('a[download="shared-download.md"]')).toBeNull();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:shared-download"), { timeout: 2000 });
  });

  it("customizes a collection in selection order using its authorized prompts even with an empty catalog", async () => {
    const collection = { ...sharedCollection, id: "Shared Collection / 2026" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([]) : shareResponse(collection, "collection")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Customize workflow" }));
    const draft = await screen.findByTestId("shared-workflow-draft");
    expect(JSON.parse(draft.textContent!)).toEqual({
      id: "shared-shared-collection-2026", title: `My ${collection.title}`,
      description: collection.description, whenToUse: [],
      steps: [
        { id: "step-1", promptId: freshPrompt.id, note: "" },
        { id: "step-2", promptId: secondPrompt.id, note: "" },
      ],
    });
    expect(JSON.parse(draft.getAttribute("data-prompt-ids")!)).toEqual([secondPrompt.id, freshPrompt.id]);
    expect(draft).toHaveAttribute("data-storage-key", "jfp-workflow-draft:shared:abc123");
  });

  it("preserves bundle instructions and usage guidance in an editable draft even when a member needs replacing", async () => {
    const bundle = {
      ...bundles[0], promptIds: [prompts[0].id, freshPrompt.id],
      workflow: "Use the first findings when running the second prompt.",
      whenToUse: ["Before releasing a change"],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([freshPrompt]) : shareResponse(bundle, "bundle")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(`Unavailable: ${prompts[0].id}`));
    fireEvent.click(screen.getByRole("button", { name: "Customize workflow" }));
    const draft = JSON.parse((await screen.findByTestId("shared-workflow-draft")).textContent!);
    expect(draft.steps).toEqual([
      { id: "step-1", promptId: prompts[0].id, note: bundle.workflow },
      { id: "step-2", promptId: freshPrompt.id, note: "" },
    ]);
    expect(draft.whenToUse).toEqual(bundle.whenToUse);
  });

  it("downloads a workflow document with repeated steps and handoff notes instead of flattening the selection", async () => {
    const workflow: Workflow = {
      id: "review-again", title: "Review again", description: "A complete handoff", whenToUse: ["Before release"],
      steps: [
        { id: "first", promptId: freshPrompt.id, note: "Identify the issues" },
        { id: "second", promptId: secondPrompt.id, note: "Apply the findings" },
        { id: "third", promptId: freshPrompt.id, note: "Verify the fixes" },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([freshPrompt, secondPrompt]) : shareResponse(workflow, "workflow")));
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:workflow-export");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    const button = await screen.findByRole("button", { name: "Download Markdown" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Step 1 Project"), { target: { value: "Workflow input" } });
    fireEvent.change(screen.getByLabelText("Step 3 Project"), { target: { value: "Workflow input" } });
    fireEvent.click(button);
    await waitFor(() => expect(createUrl).toHaveBeenCalledOnce());
    const markdown = await (createUrl.mock.calls[0][0] as Blob).text();
    expect(downloads).toEqual(["review-again.md"]);
    expect(markdown).toContain("### Step 1: New Shared Prompt");
    expect(markdown).toContain("### Step 2: Second Shared Prompt");
    expect(markdown).toContain("### Step 3: New Shared Prompt");
    expect(markdown.split(freshPrompt.content.replace("{{PROJECT}}", "Workflow input"))).toHaveLength(3);
    expect(markdown).toContain("Verify the fixes");
    expect(markdown).toContain("Before release");
  });

  it("unmounts the previous editor before navigating to a protected share and uses a separate draft after unlocking", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/share/abc123") return shareResponse(sharedCollection, "collection");
      if (url.endsWith("/verify")) return shareResponse(secondPrompt, "prompt", "protected-next");
      return Response.json({ requiresPassword: true }, { status: 401 });
    }));
    const { rerender } = render(<SharePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Customize workflow" }));
    const previous = await screen.findByTestId("shared-workflow-draft");
    mockParams.linkCode = "protected-next";
    rerender(<SharePage />);
    await waitFor(() => expect(screen.getByText("Password Protected")).toBeInTheDocument());
    expect(previous).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Customize workflow" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    fireEvent.click(await screen.findByRole("button", { name: "Customize workflow" }));
    const next = await screen.findByTestId("shared-workflow-draft");
    expect(next).toHaveAttribute("data-storage-key", "jfp-workflow-draft:shared:protected-next");
    expect(JSON.parse(next.textContent!).steps).toEqual([{ id: "step-1", promptId: secondPrompt.id, note: "" }]);
    expect(JSON.parse(next.getAttribute("data-prompt-ids")!)).toEqual([secondPrompt.id]);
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
    expect(screen.getByRole("status")).toHaveTextContent("Some steps are unavailable in this catalog");
    expect(screen.getByText(`${prompts[0].id} — Unavailable in this catalog`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy Workflow" })).toBeDisabled();
    expect(screen.queryByText(prompts[0].content, { exact: false })).not.toBeInTheDocument();
  });

  it("prepares an authorized single prompt locally while retaining its reusable template", async () => {
    const fetch = vi.fn(async () => shareResponse(preparedPrompt, "prompt"));
    vi.stubGlobal("fetch", fetch);
    render(<SharePage />);
    const copy = await screen.findByRole("button", { name: "Copy Prompt" });
    expect(copy).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download prepared Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Template Markdown" })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 Project" }), { target: { value: "Private project" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Step 1 Style" }), { target: { value: "full" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Step 1 additional context" }), { target: { value: "Private source material" } });
    expect(copy).toBeEnabled();
    fireEvent.click(copy);
    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith("Review Private project in full mode.\n\n---\n\n**Context:**\nPrivate source material"));
    fireEvent.click(screen.getByRole("button", { name: "Copy template" }));
    await waitFor(() => expect(mockCopy).toHaveBeenLastCalledWith(preparedPrompt.content));
    expect(fetch).toHaveBeenCalledOnce();
    const stored = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.getItem(localStorage.key(index)!)).join("\n");
    expect(stored).not.toContain("Private project");
    expect(stored).not.toContain("Private source material");
  });

  it("requires authorization before collection preparation and clears inputs when navigating to another link", async () => {
    const collection: SharedCollection = { ...sharedCollection, prompts: [preparedPrompt, secondPrompt] };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/verify")
      ? shareResponse(collection, "collection", mockParams.linkCode)
      : Response.json({ requiresPassword: true }, { status: 401 })));
    const view = render(<SharePage />);
    await screen.findByText("Password Protected");
    expect(screen.queryByRole("textbox", { name: "Step 1 Project" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    const input = await screen.findByRole("textbox", { name: "Step 1 Project" });
    expect(screen.getByRole("button", { name: "Copy Collection" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "Only for the first link" } });
    expect(screen.getByRole("button", { name: "Copy Collection" })).toBeEnabled();

    mockParams.linkCode = "second-collection";
    view.rerender(<SharePage />);
    await screen.findByText("Password Protected");
    expect(screen.queryByRole("textbox", { name: "Step 1 Project" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Only for the first link/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Step 1 Project" })).toHaveValue(""));
    expect(screen.getByRole("button", { name: "Copy Collection" })).toBeDisabled();
  });

  it("prepares repeated shared workflow steps from the authorized prompts despite an empty local catalog", async () => {
    const fetch = vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([]) : shareResponse(sharedWorkflow, "workflow"));
    vi.stubGlobal("fetch", fetch);
    render(<RegistryProvider><SharePage /></RegistryProvider>);

    await waitFor(() => expect(screen.getByRole("heading", { name: "Team Review" })).toBeInTheDocument());
    const copy = screen.getByRole("button", { name: "Copy Workflow" });
    expect(copy).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Step 1 Project"), { target: { value: "First project" } });
    expect(copy).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Step 3 Project"), { target: { value: "Final project" } });
    fireEvent.change(screen.getByLabelText("Step 3 Style"), { target: { value: "full" } });
    fireEvent.click(copy);

    await waitFor(() => expect(mockCopy).toHaveBeenCalledOnce());
    const markdown = mockCopy.mock.calls[0][0] as string;
    expect(markdown).toContain("Review First project in brief mode.");
    expect(markdown).toContain("Review Final project in full mode.");
    expect(markdown.indexOf("Review First project")).toBeLessThan(markdown.indexOf(secondPrompt.content));
    expect(markdown.indexOf(secondPrompt.content)).toBeLessThan(markdown.indexOf("Review Final project"));
    for (const step of sharedWorkflow.steps) expect(markdown).toContain(step.note);
    expect(markdown).not.toContain("{{PROJECT}}");
    expect(trackHistoryView).not.toHaveBeenCalled();
    expect(fetch.mock.calls.every(([url]) => url === "/api/prompts" || url === "/api/share/abc123")).toBe(true);
  });

  it("downloads a complete prepared workflow and reusable JSON without leaking session inputs into the definition", async () => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:workflow-export");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/prompts"
      ? catalogResponse([]) : shareResponse(sharedWorkflow, "workflow")));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    await waitFor(() => expect(screen.getByLabelText("Step 1 Project")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Step 1 Project"), { target: { value: "SESSION_ONLY_FIRST" } });
    fireEvent.change(screen.getByLabelText("Step 3 Project"), { target: { value: "SESSION_ONLY_LAST" } });
    fireEvent.change(screen.getByLabelText("Step 1 additional context"), { target: { value: "PRIVATE_SESSION_CONTEXT" } });
    fireEvent.click(screen.getByRole("button", { name: "Download SKILL.md" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(1));
    const skill = await (createUrl.mock.calls[0][0] as Blob).text();
    expect(skill).toContain("SESSION_ONLY_FIRST");
    expect(skill).toContain("SESSION_ONLY_LAST");
    expect(skill).toContain("PRIVATE_SESSION_CONTEXT");
    expect(skill).toContain("Repeat the review after implementation");
    await waitFor(() => expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download editable JSON" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(2));
    const json = await (createUrl.mock.calls[1][0] as Blob).text();
    expect(json).not.toContain("SESSION_ONLY");
    expect(json).not.toContain("PRIVATE_SESSION_CONTEXT");
    expect(JSON.parse(json)).not.toHaveProperty("prompts");
    expect(JSON.parse(json)).not.toHaveProperty("inputs");
    const imported = await readWorkflowDefinition(new File([json], "team-review.workflow.json"));
    expect(imported).toEqual({
      id: sharedWorkflow.id, title: sharedWorkflow.title, description: sharedWorkflow.description,
      steps: sharedWorkflow.steps, whenToUse: sharedWorkflow.whenToUse,
    });
    expect(downloads).toEqual(["SKILL.md", "team-review.workflow.json"]);
    expect(screen.getByRole("link", { name: "Workflow Builder" })).toHaveAttribute("href", "/es/workflows");
  });

  it("keeps a custom workflow and its preparation inputs hidden until the password is verified", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/prompts") return catalogResponse([]);
      if (url.endsWith("/verify")) return shareResponse(sharedWorkflow, "workflow");
      return Response.json({ requiresPassword: true }, { status: 401 });
    }));
    render(<RegistryProvider><SharePage /></RegistryProvider>);
    await waitFor(() => expect(screen.getByText("Password Protected")).toBeInTheDocument());
    expect(screen.queryByText(sharedWorkflow.title)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Step 1 Project")).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Enter password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "View Content" }));
    await waitFor(() => expect(screen.getByLabelText("Step 1 Project")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Copy Workflow" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download editable JSON" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add to Basket" })).toBeEnabled();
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

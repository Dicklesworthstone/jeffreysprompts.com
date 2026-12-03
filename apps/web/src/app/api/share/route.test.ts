/**
 * Unit tests for /api/share route (POST)
 * @module api/share/route.test
 *
 * Uses the real registry, curated workflows, and workflow definition validation.
 * Only share-link-store, user-id, and rate-limit are mocked (internal state).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows } from "@jeffreysprompts/core/prompts/workflows";
import { MAX_WORKFLOW_FILE_BYTES, MAX_WORKFLOW_STEPS } from "@jeffreysprompts/core/prompts";
import { POST } from "./route";
import { ShareLinkStoreUnavailableError } from "@/lib/share-links/share-link-store";

// Use real IDs from the registry
const REAL_PROMPT_ID = prompts[0].id;
const REAL_BUNDLE_ID = bundles[0]?.id ?? "getting-started";
const REAL_WORKFLOW_ID = workflows[0]?.id ?? "new-feature";

function workflowDefinition() {
  return {
    id: "review-loop",
    title: "Review loop",
    description: "Plan, document, then revisit the plan.",
    steps: [
      { id: "plan", promptId: prompts[0].id, note: "Keep the proposal for the final review." },
      { id: "document", promptId: prompts[1].id, note: "Document the selected approach." },
      { id: "revisit", promptId: prompts[0].id, note: "Review again using the updated document." },
    ],
    whenToUse: [],
  };
}

const mockCreateShareLink = vi.fn();

vi.mock("@/lib/share-links/share-link-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/share-links/share-link-store")>(),
  createShareLink: (...args: unknown[]) => mockCreateShareLink(...args),
}));

vi.mock("@/lib/user-id", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/user-id")>()),
  getOrCreateUserId: () => ({
    userId: "test-user-123",
    cookie: null,
  }),
}));

vi.mock("@/lib/rate-limit", () => ({
  createRateLimiter: () => ({
    check: () => ({ allowed: true }),
  }),
  getTrustedClientIp: () => "127.0.0.1",
}));

function makeRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/share", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/share POST", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockCreateShareLink.mockReturnValue({
      linkCode: "abc123XYZ789",
      expiresAt: null,
    });
  });

  it("creates a share link for a valid prompt", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
    }));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.linkCode).toBe("abc123XYZ789");
    expect(data.url).toContain("share/abc123XYZ789");
  });

  it("creates an ordered collection under a server-generated identity", async () => {
    const promptIds = [prompts[1].id, prompts[0].id];
    const res = await POST(makeRequest({
      contentType: "collection",
      contentId: "client-chosen-id",
      collection: { title: "  My coding toolkit  ", promptIds },
      password: "private-selection",
      expiresIn: 7,
    }));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.contentType).toBe("collection");
    expect(data.contentId).toMatch(/^[a-f0-9-]{36}$/);
    expect(data.contentId).not.toBe("client-chosen-id");
    expect(mockCreateShareLink).toHaveBeenCalledWith(expect.objectContaining({
      userId: "test-user-123", contentType: "collection", contentId: data.contentId,
      collection: { title: "My coding toolkit", promptIds },
      password: "private-selection", expiresAt: expect.any(String),
    }));
  });

  it.each([
    undefined,
    null,
    { title: "Empty", promptIds: [] },
    { title: "  ", promptIds: [REAL_PROMPT_ID] },
    { title: "a".repeat(121), promptIds: [REAL_PROMPT_ID] },
    { title: "Repeated", promptIds: [REAL_PROMPT_ID, REAL_PROMPT_ID] },
    { title: "Too large", promptIds: Array.from({ length: 51 }, (_, i) => `prompt-${i}`) },
    { title: "Untrusted content", promptIds: [REAL_PROMPT_ID], prompts: [{ content: "Injected" }] },
  ])("rejects an invalid collection without writing: %j", async collection => {
    const res = await POST(makeRequest({ contentType: "collection", collection }));
    expect(res.status).toBe(400);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("rejects a collection if any selected prompt is missing", async () => {
    const res = await POST(makeRequest({
      contentType: "collection",
      collection: { title: "Incomplete", promptIds: [REAL_PROMPT_ID, "missing-prompt"] },
    }));
    expect(res.status).toBe(404);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("rejects a collection payload on an unrelated content type", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt", contentId: REAL_PROMPT_ID,
      collection: { title: "Unexpected", promptIds: [REAL_PROMPT_ID] },
    }));
    expect(res.status).toBe(400);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("creates an immutable workflow selection with repeated steps and a server-generated identity", async () => {
    const workflow = workflowDefinition();
    const res = await POST(makeRequest({
      contentType: "workflow", contentId: "client-chosen-id", workflow,
      password: "team-secret", expiresIn: 1,
    }));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.contentId).toMatch(/^[a-f0-9-]{36}$/);
    expect(data.contentId).not.toBe(workflow.id);
    expect(mockCreateShareLink).toHaveBeenCalledWith(expect.objectContaining({
      userId: "test-user-123", contentType: "workflow", contentId: data.contentId,
      workflow, password: "team-secret", expiresAt: expect.any(String),
    }));
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["no steps", { ...workflowDefinition(), steps: [] }],
    ["too many steps", { ...workflowDefinition(), steps: Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, (_, i) => ({
      id: `step-${i}`, promptId: REAL_PROMPT_ID, note: "",
    })) }],
    ["duplicate step identities", { ...workflowDefinition(), steps: [workflowDefinition().steps[0], workflowDefinition().steps[0]] }],
    ["filled workflow inputs", { ...workflowDefinition(), inputs: { PROJECT: "private project" } }],
    ["workflow context", { ...workflowDefinition(), context: "private context" }],
    ["resolved prompt bodies", { ...workflowDefinition(), prompts: [prompts[0]] }],
    ["filled step inputs", { ...workflowDefinition(), steps: [{ ...workflowDefinition().steps[0], inputs: { PROJECT: "private" } }] }],
  ])("rejects %s in a shared workflow without writing", async (_label, workflow) => {
    const res = await POST(makeRequest({ contentType: "workflow", workflow }));
    expect(res.status).toBe(400);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it.each(["inputs", "context"])("rejects top-level %s when sharing a workflow", async field => {
    const res = await POST(makeRequest({
      contentType: "workflow", workflow: workflowDefinition(), [field]: "private preparation",
    }));
    expect(res.status).toBe(400);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("rejects a workflow if any step references an unavailable prompt", async () => {
    const workflow = workflowDefinition();
    workflow.steps[1].promptId = "unavailable-prompt";
    const res = await POST(makeRequest({ contentType: "workflow", workflow }));
    expect(res.status).toBe(404);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("enforces the workflow byte limit for multibyte text", async () => {
    const workflow = {
      ...workflowDefinition(),
      steps: Array.from({ length: 68 }, (_, i) => ({
        id: `step-${i}`, promptId: REAL_PROMPT_ID, note: "é".repeat(1910),
      })),
    };
    const encoded = JSON.stringify(workflow);
    expect(encoded.length).toBeLessThan(MAX_WORKFLOW_FILE_BYTES);
    expect(new TextEncoder().encode(encoded).byteLength).toBeGreaterThan(MAX_WORKFLOW_FILE_BYTES);
    const res = await POST(makeRequest({ contentType: "workflow", workflow }));
    expect(res.status).toBe(413);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("bounds streamed requests without trusting the declared content length", async () => {
    const req = new NextRequest("http://localhost/api/share", {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "2" },
      body: JSON.stringify({ contentType: "workflow", context: "a".repeat(MAX_WORKFLOW_FILE_BYTES + 8192) }),
    });
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("rejects workflow definitions attached to unrelated content types", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt", contentId: REAL_PROMPT_ID, workflow: workflowDefinition(),
    }));
    expect(res.status).toBe(400);
    expect(mockCreateShareLink).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid JSON", async () => {
    const req = new NextRequest("http://localhost/api/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("returns 400 for missing required fields", async () => {
    const res = await POST(makeRequest({}));
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("Missing");
  });

  it("returns 400 for invalid content type", async () => {
    const res = await POST(makeRequest({
      contentType: "invalid_type",
      contentId: REAL_PROMPT_ID,
    }));
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("Invalid content type");
  });

  it("returns 404 for non-existent content", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: "does-not-exist",
    }));
    const data = await res.json();

    expect(res.status).toBe(404);
    expect(data.error).toContain("not found");
  });

  it("returns 400 for password too long", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
      password: "a".repeat(65),
    }));
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("Password");
  });

  it("accepts valid password", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
      password: "secret123",
    }));

    expect(res.status).toBe(200);
    expect(mockCreateShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ password: "secret123" })
    );
  });

  it("maps user_prompt type to prompt", async () => {
    const res = await POST(makeRequest({
      contentType: "user_prompt",
      contentId: REAL_PROMPT_ID,
    }));

    expect(res.status).toBe(200);
    expect(mockCreateShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "prompt" })
    );
  });

  it("returns 400 for invalid expiration", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
      expiresIn: "not-a-number",
    }));
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("expiration");
  });

  it("returns 400 for expiration too far in the future", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
      expiresIn: 400,
    }));
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("365 days");
  });

  it("accepts valid expiresIn", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
      expiresIn: 7,
    }));

    expect(res.status).toBe(200);
    expect(mockCreateShareLink).toHaveBeenCalledWith(
      expect.objectContaining({
        expiresAt: expect.any(String),
      })
    );
  });

  it("returns 400 for invalid password type", async () => {
    const res = await POST(makeRequest({
      contentType: "prompt",
      contentId: REAL_PROMPT_ID,
      password: 12345,
    }));
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.error).toContain("password");
  });

  it("creates share link for a bundle", async () => {
    const res = await POST(makeRequest({
      contentType: "bundle",
      contentId: REAL_BUNDLE_ID,
    }));

    expect(res.status).toBe(200);
    expect(mockCreateShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "bundle", contentId: REAL_BUNDLE_ID })
    );
  });

  it.each([
    { promptIds: [] },
    { promptIds: [REAL_PROMPT_ID, "removed-bundle-member"] },
  ])("rejects an incomplete bundle without creating a link: %j", async ({ promptIds }) => {
    const bundle = { ...bundles[0], id: "incomplete-share-bundle", promptIds };
    bundles.push(bundle);
    try {
      const response = await POST(makeRequest({ contentType: "bundle", contentId: bundle.id }));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Content not found." });
      expect(mockCreateShareLink).not.toHaveBeenCalled();
    } finally {
      bundles.splice(bundles.indexOf(bundle), 1);
    }
  });

  it("creates share link for a workflow", async () => {
    const res = await POST(makeRequest({
      contentType: "workflow",
      contentId: REAL_WORKFLOW_ID,
    }));

    expect(res.status).toBe(200);
    expect(mockCreateShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "workflow", contentId: REAL_WORKFLOW_ID })
    );
  });

  it("returns a noncacheable 503 without a share URL when storage is unavailable", async () => {
    mockCreateShareLink.mockRejectedValueOnce(new ShareLinkStoreUnavailableError());
    const res = await POST(makeRequest({ contentType: "prompt", contentId: REAL_PROMPT_ID }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).not.toHaveProperty("url");
  });
});

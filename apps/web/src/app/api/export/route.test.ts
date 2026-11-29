/**
 * Unit tests for /api/export route (GET)
 * @module api/export/route.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import JSZip from "jszip";
import { GET, POST } from "./route";
import * as promptRegistry from "@jeffreysprompts/core/prompts/registry";
import { spawnSync } from "node:child_process";

vi.mock("@/lib/rate-limit", () => ({
  createRateLimiter: () => ({
    check: vi.fn().mockResolvedValue({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
  }),
  getTrustedClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

function makeRequest(url: string): NextRequest {
  return new NextRequest(url);
}

describe("/api/export", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 400 for invalid format", async () => {
    const req = makeRequest("http://localhost/api/export?format=bad&ids=idea-wizard");
    const res = await GET(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("bad_request");
  });

  it("returns 400 when ids is missing", async () => {
    const req = makeRequest("http://localhost/api/export?format=md");
    const res = await GET(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("bad_request");
  });

  it("returns 404 when no prompts are found", async () => {
    const req = makeRequest("http://localhost/api/export?format=md&ids=does-not-exist");
    const res = await GET(req);
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.error).toBe("not_found");
    expect(data.missing).toContain("does-not-exist");
  });

  it("returns a single markdown file when requesting one id", async () => {
    const req = makeRequest("http://localhost/api/export?format=md&ids=idea-wizard");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toContain('filename="idea-wizard.md"');
    const text = await res.text();
    expect(text).toContain("# The Idea Wizard");
    expect(text).toContain("## Prompt");
  });

  it("returns a zip for multiple markdown exports", async () => {
    const req = makeRequest(
      "http://localhost/api/export?format=md&ids=idea-wizard,readme-reviser"
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain('filename="prompts.zip"');

    const buf = await res.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);

    expect(zip.file("idea-wizard.md")).toBeTruthy();
    expect(zip.file("readme-reviser.md")).toBeTruthy();

    const ideaWizardFile = zip.file("idea-wizard.md");
    if (!ideaWizardFile) {
      throw new Error("Expected idea-wizard.md in zip");
    }
    const ideaWizardMd = await ideaWizardFile.async("string");
    expect(ideaWizardMd).toContain("# The Idea Wizard");
  });

  it("includes missing.txt when some ids are missing", async () => {
    const req = makeRequest(
      "http://localhost/api/export?format=md&ids=idea-wizard,does-not-exist"
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");

    const buf = await res.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);

    expect(zip.file("idea-wizard.md")).toBeTruthy();
    expect(zip.file("missing.txt")).toBeTruthy();

    const missingFile = zip.file("missing.txt");
    if (!missingFile) {
      throw new Error("Expected missing.txt in zip");
    }
    const missing = await missingFile.async("string");
    expect(missing).toContain("does-not-exist");
  });

  it("returns a skills.zip containing per-skill folders", async () => {
    const req = makeRequest("http://localhost/api/export?format=skill&ids=idea-wizard");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain('filename="skills.zip"');

    const buf = await res.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);
    const skillFile = zip.file("idea-wizard/SKILL.md");
    expect(skillFile).toBeTruthy();
    if (!skillFile) {
      throw new Error("Expected idea-wizard/SKILL.md in skills.zip");
    }
    const skillMd = await skillFile.async("string");
    expect(skillMd).toContain("name:");
    expect(skillMd).toContain("# The Idea Wizard");
  });

  it("uses a non-empty fallback filename when prompt id sanitizes to empty", async () => {
    const basePrompt = promptRegistry.getPrompt("idea-wizard");
    if (!basePrompt) {
      throw new Error("Expected fixture prompt idea-wizard");
    }

    const originalGetPrompt = promptRegistry.getPrompt;
    vi.spyOn(promptRegistry, "getPrompt").mockImplementation((id: string) => {
      if (id === "empty-safe-id") {
        return { ...basePrompt, id: "$$$" };
      }
      return originalGetPrompt(id);
    });

    const req = makeRequest("http://localhost/api/export?format=md&ids=empty-safe-id");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toMatch(
      /filename="prompt-[a-f0-9]{8}\.md"/
    );
  });

  it("uses a non-empty fallback folder name in skill zip when prompt id sanitizes to empty", async () => {
    const basePrompt = promptRegistry.getPrompt("idea-wizard");
    if (!basePrompt) {
      throw new Error("Expected fixture prompt idea-wizard");
    }

    const originalGetPrompt = promptRegistry.getPrompt;
    vi.spyOn(promptRegistry, "getPrompt").mockImplementation((id: string) => {
      if (id === "empty-safe-id") {
        return { ...basePrompt, id: "$$$" };
      }
      return originalGetPrompt(id);
    });

    const req = makeRequest("http://localhost/api/export?format=skill&ids=empty-safe-id");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");

    const buf = await res.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);

    const entries = Object.keys(zip.files);
    expect(entries.some((name) => /^prompt-[a-f0-9]{8}\/SKILL\.md$/.test(name))).toBe(true);
  });
});


describe("POST /api/export workflows", () => {
  const workflow = {
    id: "review-cycle",
    title: "Review Cycle",
    description: "Improve the documentation, brainstorm, then review it again.",
    steps: [
      { id: "first", promptId: "readme-reviser", note: "Capture the current behavior." },
      { id: "second", promptId: "idea-wizard", note: "Use the documentation as context." },
      { id: "third", promptId: "readme-reviser", note: "Apply the selected ideas." },
    ],
    whenToUse: ["When a project needs a complete review"],
  };

  function exportRequest(body: unknown) {
    return new NextRequest("http://localhost/api/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("exports a complete markdown workflow in order, including repeated prompts and notes", async () => {
    const res = await POST(exportRequest({ workflow, format: "md" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain('filename="review-cycle.md"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).toContain("# Review Cycle");
    expect(body).toContain(workflow.whenToUse[0]);
    let previousIndex = -1;
    for (const [index, step] of workflow.steps.entries()) {
      const prompt = promptRegistry.getPrompt(step.promptId);
      if (!prompt) throw new Error("Expected registry fixture");
      const position = body.indexOf(`### Step ${index + 1}: ${prompt.title}`);
      expect(position).toBeGreaterThan(previousIndex);
      expect(body).toContain(step.note);
      expect(body).toContain(prompt.content);
      previousIndex = position;
    }
  });

  it("exports one installable SKILL.md containing the full workflow", async () => {
    const res = await POST(exportRequest({ workflow, format: "skill" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toContain('filename="SKILL.md"');
    const body = await res.text();
    expect(body).toMatch(/^---\n/);
    expect(body).toContain("x_jfp_kind: workflow");
    expect(body).toContain("name: review-cycle");
    expect(body).toContain("### Step 3:");
    expect(body).toContain(workflow.steps[2].note);
  });

  it("rejects incomplete workflows instead of silently exporting missing steps", async () => {
    const res = await POST(exportRequest({
      workflow: { ...workflow, steps: [...workflow.steps, { id: "missing", promptId: "unknown-prompt", note: "" }] },
      format: "md",
    }));
    expect(res.status).toBe(404);
    expect((await res.json()).missing).toEqual(["unknown-prompt"]);
  });

  it("rejects unsafe filenames, empty workflows, duplicate step IDs, and unsupported formats", async () => {
    const requests = [
      { workflow: { ...workflow, id: "../../escape" }, format: "md" },
      { workflow: { ...workflow, steps: [] }, format: "md" },
      { workflow: { ...workflow, steps: [workflow.steps[0], workflow.steps[0]] }, format: "md" },
      { workflow, format: "html" },
    ];
    for (const body of requests) {
      const res = await POST(exportRequest(body));
      expect(res.status).toBe(400);
    }
  });

  it("rejects malformed JSON", async () => {
    const res = await POST(new NextRequest("http://localhost/api/export", {
      method: "POST",
      body: "{",
    }));
    expect(res.status).toBe(400);
  });

  it("bounds UTF-8 request bytes before parsing a custom workflow", async () => {
    const res = await POST(exportRequest({
      workflow: { ...workflow, description: "é".repeat(140000) },
      format: "skill",
    }));
    expect(res.status).toBe(413);
  });
});

describe("POST /api/export compiled prompts", () => {
  beforeEach(() => {
    const originalGetPrompt = promptRegistry.getPrompt;
    const base = originalGetPrompt("idea-wizard")!;
    vi.spyOn(promptRegistry, "getPrompt").mockImplementation((id) => id === "compiled-prompt"
      ? {
        ...base,
        id,
        content: "Review {{APP}} for {{ENV}}.",
        variables: [
          { name: "APP", label: "Application", type: "text", required: true },
          { name: "ENV", label: "Environment", type: "select", options: ["staging", "production"], default: "staging" },
        ],
      }
      : originalGetPrompt(id));
  });

  afterEach(() => vi.restoreAllMocks());

  function exportRequest(body: unknown) {
    return new NextRequest("http://localhost/api/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it.each(["md", "skill", "install"])("preserves filled variables and private context in %s exports", async (format) => {
    const context = "Customer-specific details: café 🚀";
    const res = await POST(exportRequest({
      promptId: "compiled-prompt", format, variables: { APP: "Demo", ENV: "" }, context,
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const content = await res.text();
    expect(content).toContain("Review Demo for staging.");
    expect(content).toContain(`**Context:**\n${context}`);
    expect(content).not.toContain("{{APP}}");
    expect(content).not.toContain("{{ENV}}");
  });

  it("rejects incomplete required values and invalid select choices", async () => {
    const res = await POST(exportRequest({
      promptId: "compiled-prompt", format: "skill", variables: { APP: "  ", ENV: "invalid" },
    }));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("invalid_variables");
    expect(data.missing).toEqual(["APP"]);
    expect(data.invalid[0].name).toBe("ENV");
  });

  it("quotes shell input and avoids heredoc collisions in install exports", async () => {
    const context = "$(printf unexpected)\n`printf unexpected`\n$HOME\nJFP_SKILL\nJFP_SKILL_1\n\"quoted\"";
    const res = await POST(exportRequest({
      promptId: "compiled-prompt", format: "install", variables: { APP: "Demo" }, context,
    }));
    expect(res.status).toBe(200);
    const script = await res.text();
    expect(script).toContain("<< 'JFP_SKILL_2'");
    expect(script).toContain(context);
    const parsed = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(parsed.status, parsed.stderr).toBe(0);
  });

  it("rejects malformed variables, unsupported formats and missing prompts", async () => {
    for (const body of [
      { promptId: "compiled-prompt", format: "skill", variables: { APP: 12 } },
      { promptId: "compiled-prompt", format: "skill", variables: ["Demo"] },
      { promptId: "compiled-prompt", format: "html" },
    ]) {
      expect((await POST(exportRequest(body))).status).toBe(400);
    }
    expect((await POST(exportRequest({ promptId: "missing", format: "skill" }))).status).toBe(404);
  });

  it("bounds prompt export bytes before parsing Unicode context", async () => {
    const res = await POST(exportRequest({
      promptId: "compiled-prompt", format: "skill", variables: { APP: "Demo" }, context: "🚀".repeat(70000),
    }));
    expect(res.status).toBe(413);
  });
});

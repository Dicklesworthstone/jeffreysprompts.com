import JSZip from "jszip";
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getPrompt } from "@jeffreysprompts/core/prompts/registry";
import { generatePromptMarkdown, generateWorkflowMarkdown } from "@jeffreysprompts/core/export/markdown";
import { generateInstallOneLiner, generateSkillMd, generateWorkflowSkillMd } from "@jeffreysprompts/core/export/skills";
import { renderPrompt, validatePromptVariables } from "@jeffreysprompts/core/template";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";

// Ensure this runs in a Node.js runtime (JSZip + core export helpers rely on Node APIs).
export const runtime = "nodejs";

const MAX_IDS = 200;
const MAX_EXPORT_BYTES = 256 * 1024;

const promptExportSchema = z.object({
  promptId: z.string().min(1).max(200),
  format: z.enum(["md", "skill", "install"]),
  variables: z.record(
    z.string().min(1).max(100).regex(/^[A-Za-z0-9_]+$/),
    z.string().max(200 * 1024)
  ).default({}),
  context: z.string().max(200 * 1024).default(""),
}).strict();

const workflowExportSchema = z.object({
  format: z.enum(["md", "skill"]),
  workflow: z.object({
    id: z.string().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(2000),
    steps: z.array(z.object({
      id: z.string().min(1).max(100),
      promptId: z.string().min(1).max(200),
      note: z.string().max(4000),
    })).min(1).max(MAX_IDS).refine(
      (steps) => new Set(steps.map((step) => step.id)).size === steps.length,
      { message: "Workflow step IDs must be unique" }
    ),
    whenToUse: z.array(z.string().max(1000)).max(20),
  }),
}).strict();

const exportSchema = z.union([promptExportSchema, workflowExportSchema]);

const exportRateLimiter = createRateLimiter({
  name: "export",
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 30, // Limit exports per IP to 30/min
});

function parseIds(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .slice(0, MAX_IDS);
}

function safeIdForFilename(id: string): string {
  // Defense-in-depth: prevent path traversal or weird Content-Disposition values.
  const safeId = id.replace(/[^a-z0-9-]/gi, "");
  if (safeId) return safeId;

  // Guarantee a non-empty deterministic fallback for edge-case prompt IDs.
  const suffix = createHash("sha1").update(id).digest("hex").slice(0, 8);
  return `prompt-${suffix}`;
}

function safeDownloadName(name: string): string {
  // Only allow a conservative charset in filenames.
  return name.replace(/[^a-z0-9._-]/gi, "");
}

export async function GET(request: NextRequest) {
  const clientIp = getTrustedClientIp(request);
  const rateLimit = await exportRateLimiter.check(clientIp);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many requests", message: "Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  const { searchParams } = new URL(request.url);

  const format = searchParams.get("format");
  if (format !== "md" && format !== "skill") {
    return NextResponse.json(
      { error: "bad_request", message: "format must be one of: md, skill" },
      { status: 400 }
    );
  }

  const ids = parseIds(searchParams.get("ids") ?? searchParams.get("id"));
  if (ids.length === 0) {
    return NextResponse.json(
      { error: "bad_request", message: "ids is required" },
      { status: 400 }
    );
  }

  const found: Prompt[] = [];
  const missing: string[] = [];

  for (const id of ids) {
    const prompt = getPrompt(id);
    if (prompt) {
      found.push(prompt);
    } else {
      missing.push(id);
    }
  }

  if (found.length === 0) {
    return NextResponse.json(
      { error: "not_found", message: "No prompts found for provided ids", missing },
      { status: 404 }
    );
  }

  if (format === "md" && found.length === 1 && missing.length === 0) {
    const prompt = found[0];
    const safeId = safeIdForFilename(prompt.id);
    const markdown = generatePromptMarkdown(prompt);
    return new NextResponse(markdown, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeDownloadName(`${safeId}.md`)}"`,
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  const zip = new JSZip();

  if (format === "md") {
    for (const prompt of found) {
      const safeId = safeIdForFilename(prompt.id);
      zip.file(`${safeId}.md`, generatePromptMarkdown(prompt));
    }
    if (missing.length > 0) {
      zip.file("missing.txt", `${missing.join("\n")}\n`);
    }

    const buffer = await zip.generateAsync({ type: "arraybuffer" });
    return new NextResponse(buffer, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="prompts.zip"`,
        // Not strictly cacheable across users, but safe enough for public prompts.
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  // format === "skill"
  for (const prompt of found) {
    const safeId = safeIdForFilename(prompt.id);
    zip.file(`${safeId}/SKILL.md`, generateSkillMd(prompt));
  }
  if (missing.length > 0) {
    zip.file("missing.txt", `${missing.join("\n")}\n`);
  }

  const buffer = await zip.generateAsync({ type: "arraybuffer" });
  return new NextResponse(buffer, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="skills.zip"`,
      "Cache-Control": "public, max-age=3600",
    },
  });
}


/**
 * Export a compiled prompt or an ordered workflow as one document. Custom
 * variables, context and draft content never enter URLs or shared caches.
 */
export async function POST(request: NextRequest) {
  const rateLimit = await exportRateLimiter.check(getTrustedClientIp(request));
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many requests", message: "Please try again later." },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
    );
  }

  let input: unknown;
  const reader = request.body?.getReader();
  if (!reader) {
    return NextResponse.json(
      { error: "bad_request", message: "A prompt or workflow export request is required" },
      { status: 400 }
    );
  }

  try {
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_EXPORT_BYTES) {
        await reader.cancel();
        return NextResponse.json(
          { error: "payload_too_large", message: "Export request must be smaller than 256 KB" },
          { status: 413 }
        );
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    input = JSON.parse(chunks.join(""));
  } catch {
    return NextResponse.json(
      { error: "bad_request", message: "Request body must be valid JSON" },
      { status: 400 }
    );
  } finally {
    reader.releaseLock();
  }

  const parsed = exportSchema.safeParse(input);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "bad_request", message: "Provide a valid prompt or workflow and export format" },
      { status: 400 }
    );
  }

  if ("promptId" in parsed.data) {
    const { promptId, format, variables, context } = parsed.data;
    const prompt = getPrompt(promptId);
    if (!prompt) {
      return NextResponse.json(
        { error: "not_found", message: "Prompt not found" },
        { status: 404 }
      );
    }

    const validation = validatePromptVariables(prompt, variables);
    if (validation.missing.length || validation.invalid.length) {
      return NextResponse.json(
        {
          error: "invalid_variables",
          message: "Complete the required fields and select valid options before exporting.",
          ...validation,
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    let rendered = renderPrompt(prompt, variables);
    if (context.trim()) rendered += `\n\n---\n\n**Context:**\n${context}`;
    const compiled = { ...prompt, content: rendered };
    const content = format === "install"
      ? generateInstallOneLiner(compiled)
      : format === "skill"
        ? generateSkillMd(compiled)
        : generatePromptMarkdown(compiled);
    const safeId = safeIdForFilename(prompt.id);
    const filename = format === "install" ? `${safeId}.sh`
      : format === "skill" ? `${safeId}.SKILL.md` : `${safeId}.md`;
    return new NextResponse(content, {
      headers: {
        "Content-Type": format === "install"
          ? "text/x-shellscript; charset=utf-8" : "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const { workflow, format } = parsed.data;
  const missing = [...new Set(workflow.steps.map((step) => step.promptId))]
    .filter((id) => !getPrompt(id));
  if (missing.length > 0) {
    return NextResponse.json(
      { error: "not_found", message: "Some workflow prompts are unavailable", missing },
      { status: 404 }
    );
  }

  const content = format === "skill"
    ? generateWorkflowSkillMd(workflow)
    : generateWorkflowMarkdown(workflow);
  const filename = format === "skill" ? "SKILL.md" : `${workflow.id}.md`;
  return new NextResponse(content, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

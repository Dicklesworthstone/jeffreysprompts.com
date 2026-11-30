/**
 * GET /install.sh — install the catalog, a curated bundle (?bundle=<id>),
 * or selected prompts (?ids=<id>,<id>) as Claude Code skills.
 */
import { NextResponse } from "next/server";
import { prompts, featuredPrompts, getPrompt } from "@jeffreysprompts/core/prompts/registry";
import { getBundle } from "@jeffreysprompts/core/prompts/bundles";
import { generateInstallScript } from "@jeffreysprompts/core/export/skills";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function scriptResponse(script: string, status = 200): NextResponse {
  return new NextResponse(script, {
    status,
    headers: {
      "Content-Type": "text/x-shellscript; charset=utf-8",
      "Content-Disposition": 'inline; filename="install.sh"',
      "Cache-Control": status === 200 ? "public, max-age=3600, stale-while-revalidate=86400" : "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function selectionError(message: string, status: number): NextResponse {
  // Only fixed diagnostics are embedded in this executable response.
  return scriptResponse(`#!/usr/bin/env bash\necho '${message}' >&2\nexit 1\n`, status);
}

export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const projectEnabled = ["1", "true", "yes"].includes(params.get("project") ?? "");
  const targetDir = projectEnabled ? "$PWD/.claude/skills" : undefined;
  const bundles = params.getAll("bundle");
  const idLists = params.getAll("ids");
  let selection = params.get("featured") === "true" ? featuredPrompts : prompts;

  if (bundles.length > 1 || (bundles.length && idLists.length)) {
    return selectionError("Specify one bundle or a list of prompt IDs.", 400);
  }

  if (bundles.length || idLists.length) {
    const bundle = bundles.length ? getBundle(bundles[0]) : undefined;
    if (bundles.length && !bundle) return selectionError("No matching bundle found.", 404);
    const ids = bundle?.promptIds ?? idLists.flatMap((value) => value.split(",").map((id) => id.trim()).filter(Boolean));
    if (!ids.length) return selectionError("The selection contains no prompt IDs.", 400);

    selection = [];
    for (const id of new Set(ids)) {
      const prompt = getPrompt(id);
      if (!prompt) return selectionError("No matching prompts found for one or more requested IDs.", 404);
      selection.push(prompt);
    }
  }

  return scriptResponse(generateInstallScript(selection, targetDir));
}

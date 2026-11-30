import { NextRequest, NextResponse } from "next/server";
import { buildRegistryPayload, buildPromptList } from "@jeffreysprompts/core/export";
import { createHash } from "node:crypto";

export const runtime = "nodejs";

const registry = buildRegistryPayload(
  process.env.JFP_REGISTRY_VERSION,
  process.env.JFP_REGISTRY_GENERATED_AT
);
const registryJson = JSON.stringify(registry);

function entityTag(body: string): string {
  return `"${createHash("sha256").update(body).digest("hex")}"`;
}

const registryTag = entityTag(registryJson);

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const category = searchParams.get("category");
  const tag = searchParams.get("tag");
  const featured = searchParams.get("featured") === "true";
  const minimal = searchParams.get("minimal") === "true";

  let body = registryJson;
  let etag = registryTag;
  if (category || tag || featured || minimal) {
    const selected = registry.prompts.filter((prompt) =>
      (!category || prompt.category === category)
      && (!tag || prompt.tags.includes(tag))
      && (!featured || prompt.featured)
    );
    const data = minimal
      ? {
        prompts: buildPromptList(selected),
        meta: { count: selected.length, categories: registry.meta.categories, tags: registry.meta.tags },
      }
      : { ...registry, prompts: selected, meta: { ...registry.meta, promptCount: selected.length } };
    body = JSON.stringify(data);
    etag = entityTag(body);
  }

  const headers = {
    ETag: etag,
    "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
    Vary: "Accept-Encoding",
  };
  const validators = request.headers.get("if-none-match")?.split(",");
  if (validators?.some((value) => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag)) {
    return new NextResponse(null, { status: 304, headers });
  }
  return new NextResponse(body, {
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * Unit tests for /install.sh route (GET)
 * @module install.sh/route.test
 */

import { describe, it, expect } from "vitest";
import { getBundle } from "@jeffreysprompts/core/prompts/bundles";
import { GET } from "./route";

describe("/install.sh", () => {
  it("returns an install script for a single id", async () => {
    const req = new Request("http://localhost/install.sh?ids=idea-wizard");
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/x-shellscript");

    const script = await res.text();
    expect(script).toContain('SKILLS_DIR="$HOME/.config/claude/skills"');
    expect(script).toContain('echo "Installing JeffreysPrompts skills');
    expect(script).toContain("$SKILLS_DIR/idea-wizard");
    expect(script).toContain('SKILL.md"');
  });

  it("supports project=1 to target $PWD/.claude/skills", async () => {
    const req = new Request("http://localhost/install.sh?ids=idea-wizard&project=1");
    const res = await GET(req);

    expect(res.status).toBe(200);
    const script = await res.text();
    expect(script).toContain('SKILLS_DIR="$PWD/.claude/skills"');
    expect(script).toContain("$SKILLS_DIR/idea-wizard");
  });

  it("returns 404 when ids contains no known prompts", async () => {
    const req = new Request("http://localhost/install.sh?ids=does-not-exist");
    const res = await GET(req);

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/x-shellscript");
    const script = await res.text();
    expect(script).toContain("No matching prompts found");
    expect(script).toContain("exit 1");
  });

  it("installs the published members of a curated bundle in order", async () => {
    const bundle = getBundle("getting-started")!;
    const res = await GET(new Request("http://localhost/install.sh?bundle=getting-started&project=true"));
    expect(res.status).toBe(200);
    const script = await res.text();
    expect(script).toContain('SKILLS_DIR="$PWD/.claude/skills"');
    const installDirs = [...script.matchAll(/mkdir -p "\$SKILLS_DIR\/([^"]+)"/g)].map((match) => match[1]);
    expect(installDirs).toEqual(bundle.promptIds);
  });

  it("preserves repeated ID parameter order and installs each member once", async () => {
    const res = await GET(new Request("http://localhost/install.sh?ids=readme-reviser&ids=idea-wizard,readme-reviser"));
    const script = await res.text();
    const installDirs = [...script.matchAll(/mkdir -p "\$SKILLS_DIR\/([^"]+)"/g)].map((match) => match[1]);
    expect(installDirs).toEqual(["readme-reviser", "idea-wizard"]);
  });

  it.each([
    ["ids=", 400], ["ids=,,,", 400], ["ids=idea-wizard,no-such-id", 404],
    ["bundle=missing", 404], ["bundle=getting-started&ids=idea-wizard", 400],
  ])("rejects %s before emitting any installation commands", async (query, status) => {
    const res = await GET(new Request("http://localhost/install.sh?" + query));
    expect(res.status).toBe(status);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const script = await res.text();
    expect(script).toContain("exit 1");
    expect(script).not.toContain("mkdir");
  });
});

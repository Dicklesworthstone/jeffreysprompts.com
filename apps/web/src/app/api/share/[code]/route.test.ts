/**
 * Tests for /api/share/[code] (GET, PUT, DELETE)
 */
import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET, PUT, DELETE } from "./route";
import { POST as createLink } from "../route";
import { POST as verifyLink } from "./verify/route";
import { GET as listOwnedLinks } from "../mine/route";
import { prompts } from "@jeffreysprompts/core/prompts/registry";
import { bundles } from "@jeffreysprompts/core/prompts/bundles";
import { workflows } from "@jeffreysprompts/core/prompts/workflows";
import { createShareLink, getShareLinkByCode } from "@/lib/share-links/share-link-store";
import { USER_ID_COOKIE_NAME, createUserIdCookieValue } from "@/lib/user-id";

function clearStores() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g["__jfp_share_link_store__"];
  delete g["__jfp_rate_limiter_share-link-lookups__"];
}

function makeContext(code: string) {
  return { params: Promise.resolve({ code }) };
}

describe("/api/share/[code]", () => {
  beforeEach(() => {
    clearStores();
  });

  describe("GET", () => {
    it("returns 400 for empty code", async () => {
      const res = await GET(
        new NextRequest("http://localhost/api/share/ "),
        makeContext(" ")
      );
      expect(res.status).toBe(400);
    });

    it("returns 404 for non-existent code", async () => {
      const res = await GET(
        new NextRequest("http://localhost/api/share/nonexistent"),
        makeContext("nonexistent")
      );
      expect(res.status).toBe(404);
    });

    it("returns expiresAt for expired links", async () => {
      const expiredAt = new Date(Date.now() - 60_000).toISOString();
      const link = await createShareLink({
        contentType: "prompt",
        contentId: "idea-wizard",
        expiresAt: expiredAt,
      });

      const res = await GET(
        new NextRequest(`http://localhost/api/share/${link.linkCode}`),
        makeContext(link.linkCode)
      );

      expect(res.status).toBe(410);
      const payload = await res.json();
      expect(payload.expiresAt).toBe(expiredAt);
    });
  });

  describe("PUT", () => {
    it("returns 400 for empty code", async () => {
      const res = await PUT(
        new NextRequest("http://localhost/api/share/ ", {
          method: "PUT",
          body: JSON.stringify({}),
        }),
        makeContext(" ")
      );
      expect(res.status).toBe(400);
    });

    it("returns 404 for non-existent code", async () => {
      const res = await PUT(
        new NextRequest("http://localhost/api/share/nonexistent", {
          method: "PUT",
          body: JSON.stringify({}),
        }),
        makeContext("nonexistent")
      );
      expect(res.status).toBe(404);
    });
  });

  describe("DELETE", () => {
    it("returns 400 for empty code", async () => {
      const res = await DELETE(
        new NextRequest("http://localhost/api/share/ ", { method: "DELETE" }),
        makeContext(" ")
      );
      expect(res.status).toBe(400);
    });

    it("returns 404 for non-existent code", async () => {
      const res = await DELETE(
        new NextRequest("http://localhost/api/share/nonexistent", { method: "DELETE" }),
        makeContext("nonexistent")
      );
      expect(res.status).toBe(404);
    });
  });

  it("keeps owner settings, password verification and revocation consistent", async () => {
    const userId = "share-owner";
    const link = await createShareLink({
      userId, contentType: "prompt", contentId: "idea-wizard",
    });
    const request = (method: string, body?: unknown, owner = userId) => {
      const req = new NextRequest(`http://localhost/api/share/${link.linkCode}`, {
        method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      req.cookies.set(USER_ID_COOKIE_NAME, createUserIdCookieValue(owner));
      return req;
    };

    const first = await GET(request("GET"), makeContext(link.linkCode));
    expect(first.status).toBe(200);
    expect((await first.json()).link.viewCount).toBe(1);
    expect(first.headers.get("cache-control")).toContain("no-store");

    const unauthorized = await PUT(request("PUT", { password: "secret" }, "other-owner"), makeContext(link.linkCode));
    expect(unauthorized.status).toBe(403);
    const protectedLink = await PUT(request("PUT", { password: "secret" }), makeContext(link.linkCode));
    expect(protectedLink.status).toBe(200);
    const denied = await GET(request("GET"), makeContext(link.linkCode));
    expect(denied.status).toBe(401);
    expect(denied.headers.get("cache-control")).toContain("no-store");

    const removed = await PUT(request("PUT", { password: null }), makeContext(link.linkCode));
    expect(removed.status).toBe(200);
    expect((await GET(request("GET"), makeContext(link.linkCode))).status).toBe(200);
    const revoked = await DELETE(request("DELETE"), makeContext(link.linkCode));
    expect(revoked.status).toBe(200);
    const gone = await GET(request("GET"), makeContext(link.linkCode));
    expect(gone.status).toBe(404);
    expect(gone.headers.get("cache-control")).toContain("no-store");
    expect((await getShareLinkByCode(link.linkCode))?.viewCount).toBe(2);
  });

  it("shares a basket selection through creation, viewing, password protection and revocation", async () => {
    const userId = "collection-owner";
    const selection = [prompts[1], prompts[0]];
    const request = (path: string, method = "GET", body?: unknown, owner = userId) => {
      const req = new NextRequest(`http://localhost/api/share${path}`, {
        method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100.220" },
      });
      req.cookies.set(USER_ID_COOKIE_NAME, createUserIdCookieValue(owner));
      return req;
    };
    const created = await createLink(request("", "POST", {
      contentType: "collection",
      collection: { title: "Team toolkit", promptIds: selection.map(prompt => prompt.id) },
      expiresIn: 1,
    }));
    expect(created.status).toBe(200);
    const metadata = await created.json();
    const path = `/${metadata.linkCode}`;
    const context = makeContext(metadata.linkCode);
    const viewed = await GET(request(path), context);
    expect(viewed.status).toBe(200);
    const shared = await viewed.json();
    expect(shared.content).toMatchObject({
      id: metadata.contentId, title: "Team toolkit",
      promptIds: selection.map(prompt => prompt.id), prompts: selection,
    });
    expect(viewed.headers.get("cache-control")).toContain("no-store");

    const mine = await listOwnedLinks(request("/mine"));
    const ownLink = (await mine.json()).links[0];
    expect(ownLink).toMatchObject({ contentType: "collection", contentTitle: "Team toolkit" });
    expect(ownLink).not.toHaveProperty("collection");
    expect(ownLink).not.toHaveProperty("passwordHash");
    const stranger = await listOwnedLinks(request("/mine", "GET", undefined, "stranger"));
    expect((await stranger.json()).links).toEqual([]);

    const unauthorized = await PUT(request(path, "PUT", { password: "new-secret" }, "stranger"), context);
    expect(unauthorized.status).toBe(403);
    expect((await PUT(request(path, "PUT", { password: "new-secret" }), context)).status).toBe(200);
    const locked = await GET(request(path), context);
    expect(locked.status).toBe(401);
    expect(await locked.json()).toEqual({ requiresPassword: true });
    const wrong = await verifyLink(request(path + "/verify", "POST", { password: "wrong" }), context);
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).not.toHaveProperty("content");
    const unlocked = await verifyLink(request(path + "/verify", "POST", { password: "new-secret" }), context);
    expect(unlocked.status).toBe(200);
    expect((await unlocked.json()).content).toEqual(shared.content);

    expect((await DELETE(request(path, "DELETE"), context)).status).toBe(200);
    expect((await GET(request(path), context)).status).toBe(404);
    expect((await verifyLink(request(path + "/verify", "POST", { password: "new-secret" }), context)).status).toBe(404);
  });

  it("does not return a partial collection when a member is unavailable", async () => {
    const link = await createShareLink({
      contentType: "collection", contentId: "missing-member",
      collection: { title: "Incomplete selection", promptIds: [prompts[0].id, "removed-prompt"] },
    });
    const response = await GET(
      new NextRequest(`http://localhost/api/share/${link.linkCode}`), makeContext(link.linkCode),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).not.toHaveProperty("content");
    expect((await getShareLinkByCode(link.linkCode))?.viewCount).toBe(0);
  });

  it.each([false, true])("resolves a complete bundle for preparation after authorization (protected=%s)", async protectedLink => {
    const selected = [prompts[1], prompts[0]];
    const bundle = {
      ...bundles[0], id: "shared-preparation-bundle",
      title: "Plan, document, and revisit",
      promptIds: [selected[0].id, selected[1].id, selected[0].id],
      workflow: "Revisit the first prompt after documenting the decision.",
      whenToUse: ["Before a substantial release."],
    };
    bundles.push(bundle);
    try {
      const request = (path: string, method = "GET", body?: unknown) => new NextRequest(
        `http://localhost/api/share${path}`, {
          method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100.224" },
        },
      );
      const created = await createLink(request("", "POST", {
        contentType: "bundle", contentId: bundle.id, password: protectedLink ? "bundle-secret" : null,
      }));
      expect(created.status).toBe(200);
      const { linkCode } = await created.json();
      const path = `/${linkCode}`;
      const context = makeContext(linkCode);

      if (protectedLink) {
        const locked = await GET(request(path), context);
        expect(locked.status).toBe(401);
        expect(await locked.json()).toEqual({ requiresPassword: true });
        const denied = await verifyLink(request(path + "/verify", "POST", { password: "wrong" }), context);
        expect(denied.status).toBe(401);
        expect(await denied.json()).not.toHaveProperty("content");
        expect((await getShareLinkByCode(linkCode))?.viewCount).toBe(0);
      }

      const read = () => protectedLink
        ? verifyLink(request(path + "/verify", "POST", { password: "bundle-secret" }), context)
        : GET(request(path), context);
      const response = await read();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const payload = await response.json();
      expect(payload.link.contentType).toBe("bundle");
      expect(payload.content).toEqual({ ...bundle, prompts: selected });
      expect((await getShareLinkByCode(linkCode))?.viewCount).toBe(1);

      // A later catalog change must not produce a partial document or count
      // an unsuccessful visit, even when the visitor knows the password.
      bundle.promptIds = [selected[0].id, "removed-bundle-member", selected[0].id];
      const unavailable = await read();
      expect(unavailable.status).toBe(404);
      expect(await unavailable.json()).not.toHaveProperty("content");
      expect((await getShareLinkByCode(linkCode))?.viewCount).toBe(1);
    } finally {
      bundles.splice(bundles.indexOf(bundle), 1);
    }
  });

  it("shares the exact custom workflow through verification, owner settings and revocation", async () => {
    const userId = "workflow-owner";
    const workflow = {
      // A custom draft may reuse a curated ID; its definition must take priority.
      id: workflows[0].id, title: "Our review loop", description: "Return to the plan after documentation.",
      steps: [
        { id: "plan", promptId: prompts[1].id, note: "Keep the proposal for the final review." },
        { id: "document", promptId: prompts[0].id, note: "Capture the decisions." },
        { id: "revisit", promptId: prompts[1].id, note: "Review with the updated document." },
      ],
      whenToUse: [],
    };
    const request = (path: string, method = "GET", body?: unknown, owner = userId) => {
      const req = new NextRequest(`http://localhost/api/share${path}`, {
        method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100.221" },
      });
      req.cookies.set(USER_ID_COOKIE_NAME, createUserIdCookieValue(owner));
      return req;
    };
    const created = await createLink(request("", "POST", {
      contentType: "workflow", workflow, password: "team-secret", expiresIn: 1,
    }));
    expect(created.status).toBe(200);
    const metadata = await created.json();
    expect(metadata.contentId).not.toBe(workflow.id);
    const path = `/${metadata.linkCode}`;
    const context = makeContext(metadata.linkCode);

    const locked = await GET(request(path), context);
    expect(locked.status).toBe(401);
    expect(await locked.json()).toEqual({ requiresPassword: true });
    expect((await getShareLinkByCode(metadata.linkCode))?.viewCount).toBe(0);
    const wrong = await verifyLink(request(`${path}/verify`, "POST", { password: "wrong" }), context);
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).not.toHaveProperty("content");
    const unlocked = await verifyLink(request(`${path}/verify`, "POST", { password: "team-secret" }), context);
    expect(unlocked.status).toBe(200);
    const expectedContent = { ...workflow, prompts: [prompts[1], prompts[0]] };
    expect((await unlocked.json()).content).toEqual(expectedContent);
    expect(unlocked.headers.get("cache-control")).toContain("no-store");

    const mine = await listOwnedLinks(request("/mine"));
    const ownLink = (await mine.json()).links[0];
    expect(ownLink).toMatchObject({ contentType: "workflow", contentTitle: workflow.title, contentId: metadata.contentId });
    expect(ownLink).not.toHaveProperty("workflow");
    expect(ownLink).not.toHaveProperty("passwordHash");
    const stranger = await listOwnedLinks(request("/mine", "GET", undefined, "stranger"));
    expect((await stranger.json()).links).toEqual([]);
    expect((await PUT(request(path, "PUT", { password: null }, "stranger"), context)).status).toBe(403);
    expect((await DELETE(request(path, "DELETE", undefined, "stranger"), context)).status).toBe(403);
    expect((await PUT(request(path, "PUT", { password: null }), context)).status).toBe(200);

    const viewed = await GET(request(path), context);
    expect(viewed.status).toBe(200);
    expect((await viewed.json()).content).toEqual(expectedContent);
    expect((await getShareLinkByCode(metadata.linkCode))?.viewCount).toBe(2);
    expect((await DELETE(request(path, "DELETE"), context)).status).toBe(200);
    expect((await GET(request(path), context)).status).toBe(404);
    expect((await verifyLink(request(`${path}/verify`, "POST", { password: "team-secret" }), context)).status).toBe(404);
  });

  it("resolves authoritative prompt bodies for existing curated workflow shares", async () => {
    const workflow = workflows[0];
    const link = await createShareLink({ contentType: "workflow", contentId: workflow.id });
    const response = await GET(new NextRequest(`http://localhost/api/share/${link.linkCode}`, {
      headers: { "x-forwarded-for": "198.51.100.222" },
    }), makeContext(link.linkCode));
    expect(response.status).toBe(200);
    expect((await response.json()).content).toEqual({
      ...workflow,
      prompts: [...new Set(workflow.steps.map(step => step.promptId))].map(id => prompts.find(prompt => prompt.id === id)),
    });
  });

  it.each([false, true])("does not disclose partial workflows when a step disappears (protected=%s)", async protectedLink => {
    const link = await createShareLink({
      contentType: "workflow", contentId: "missing-step", password: protectedLink ? "secret" : null,
      workflow: {
        id: "missing-step", title: "Incomplete workflow", description: "", whenToUse: [],
        steps: [
          { id: "first", promptId: prompts[0].id, note: "" },
          { id: "second", promptId: "removed-prompt", note: "" },
        ],
      },
    });
    const request = new NextRequest(`http://localhost/api/share/${link.linkCode}`, {
      ...(protectedLink ? { method: "POST", body: JSON.stringify({ password: "secret" }) } : {}),
      headers: { "x-forwarded-for": "198.51.100.223" },
    });
    const response = protectedLink
      ? await verifyLink(request, makeContext(link.linkCode))
      : await GET(request, makeContext(link.linkCode));
    expect(response.status).toBe(404);
    expect(await response.json()).not.toHaveProperty("content");
    expect((await getShareLinkByCode(link.linkCode))?.viewCount).toBe(0);
  });
});

/**
 * Tests for /api/share/[code] (GET, PUT, DELETE)
 */
import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET, PUT, DELETE } from "./route";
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
});

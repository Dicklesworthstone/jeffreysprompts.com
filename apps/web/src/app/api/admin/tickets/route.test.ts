/**
 * Tests for /api/admin/tickets (GET, PUT)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { createSupportTicket, getSupportTicket } from "@/lib/support/ticket-store";
import { GET, PUT } from "./route";

const TOKEN = randomUUID();
const NO_STORE = "private, no-store, max-age=0";

function seedTicket() {
  return createSupportTicket({
    name: "A Developer", email: "developer@example.com", subject: "CLI fails to refresh",
    message: "Steps:\n1. Start the CLI\n2. Refresh", category: "technical", priority: "high",
    reviewNote: "Review this report privately",
  });
}

function updateRequest(payload: Record<string, unknown>) {
  return authedRequest("http://localhost/api/admin/tickets", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
}

function authedRequest(url: string, init?: RequestInit): NextRequest {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${TOKEN}`);
  return new NextRequest(url, { ...init, headers, signal: (init as unknown as Record<string, unknown>)?.signal || undefined } as unknown as Record<string, unknown>);
}

function clearStore() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g["__jfp_support_ticket_store__"];
}

describe("/api/admin/tickets", () => {
  const envBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    envBackup.JFP_ADMIN_TOKEN = process.env.JFP_ADMIN_TOKEN;
    envBackup.JFP_ADMIN_ROLE = process.env.JFP_ADMIN_ROLE;
    process.env.JFP_ADMIN_TOKEN = TOKEN;
    process.env.JFP_ADMIN_ROLE = "super_admin";
    clearStore();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe("GET", () => {
    it("returns 401 without token", async () => {
      const res = await GET(new NextRequest("http://localhost/api/admin/tickets"));
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
    });

    it("returns 403 for wrong role", async () => {
      process.env.JFP_ADMIN_ROLE = "moderator";
      const res = await GET(authedRequest("http://localhost/api/admin/tickets"));
      expect(res.status).toBe(403);
    });

    it("returns tickets with pagination and filters", async () => {
      const res = await GET(authedRequest("http://localhost/api/admin/tickets"));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
      const data = await res.json();
      expect(Array.isArray(data.tickets)).toBe(true);
      expect(data.pagination).toBeDefined();
      expect(data.filters).toBeDefined();
      expect(data.filters.statuses).toBeDefined();
      expect(data.filters.categories).toBeDefined();
      expect(data.stats).toBeDefined();
    });

    it("clamps limit to max 50", async () => {
      const res = await GET(authedRequest("http://localhost/api/admin/tickets?limit=200"));
      const data = await res.json();
      expect(data.pagination.limit).toBe(50);
    });

    it("normalizes invalid status to all", async () => {
      const res = await GET(
        authedRequest("http://localhost/api/admin/tickets?status=bogus")
      );
      expect(res.status).toBe(200);
    });

    it("paginates across tickets beyond the former 500 item source cap", async () => {
      for (let i = 0; i < 501; i++) {
        createSupportTicket({
          name: "Pagination User",
          email: `pagination-${i}@example.com`,
          subject: `Pagination ticket ${i}`,
          message: "Need help with pagination.",
          category: "technical",
          priority: "normal",
        });
      }

      const res = await GET(
        authedRequest("http://localhost/api/admin/tickets?limit=50&page=11")
      );
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.pagination.total).toBe(501);
      expect(data.pagination.totalPages).toBe(11);
      expect(data.tickets).toHaveLength(1);
    });
  });

  describe("PUT", () => {
    it("returns 401 without token", async () => {
      const res = await PUT(
        new NextRequest("http://localhost/api/admin/tickets", {
          method: "PUT",
          body: JSON.stringify({ ticketNumber: "TK-001" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(401);
    });

    it("returns 400 for missing ticketNumber", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/admin/tickets", {
          method: "PUT",
          body: JSON.stringify({}),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe(NO_STORE);
    });

    it("returns 404 for unknown ticket", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/admin/tickets", {
          method: "PUT",
          body: JSON.stringify({ ticketNumber: "NONEXISTENT", status: "closed", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(404);
    });

    it("returns 400 for invalid status", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/admin/tickets", {
          method: "PUT",
          body: JSON.stringify({ ticketNumber: "TK-FAKE", status: "invalid_status" }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("handles invalid JSON body", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/admin/tickets", {
          method: "PUT",
          body: "not json",
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });

    it("handles non-object JSON body", async () => {
      const res = await PUT(
        authedRequest("http://localhost/api/admin/tickets", {
          method: "PUT",
          body: JSON.stringify(null),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(400);
    });
  });

  it("returns safe queue summaries and a separate complete private conversation", async () => {
    const ticket = seedTicket();
    const list = await GET(authedRequest("http://localhost/api/admin/tickets"));
    const queue = await list.json();
    expect(queue.canManage).toBe(true);
    expect(queue.tickets[0]).not.toHaveProperty("accessToken");
    expect(queue.tickets[0]).not.toHaveProperty("message");
    expect(queue.tickets[0]).not.toHaveProperty("messages");
    expect(queue.tickets[0]).not.toHaveProperty("notes");
    const detail = await GET(authedRequest("http://localhost/api/admin/tickets?ticketNumber=" + ticket.ticketNumber));
    expect(detail.headers.get("cache-control")).toBe(NO_STORE);
    const body = await detail.json();
    expect(body.ticket.messages[0].body).toBe(ticket.message);
    expect(body.ticket.notes[0].body).toBe("Review this report privately");
    expect(body.ticket).not.toHaveProperty("accessToken");
  });

  it("applies a reply, internal note and explicit resolved status in one edit", async () => {
    const ticket = seedTicket();
    const response = await PUT(updateRequest({
      ticketNumber: ticket.ticketNumber, expectedUpdatedAt: ticket.updatedAt, status: "resolved",
      reply: "The issue is fixed.\nPlease retry.", note: "Confirmed with the reporter.",
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ticket.status).toBe("resolved");
    expect(body.ticket.messages).toHaveLength(2);
    expect(body.ticket.messages[1].body).toBe("The issue is fixed.\nPlease retry.");
    expect(body.ticket.notes).toHaveLength(2);
    expect(body.ticket.updatedAt > ticket.createdAt).toBe(true);
    expect(body.ticket).not.toHaveProperty("accessToken");
  });

  it.each([12, " ", "x".repeat(2001)])("validates every field before changing status or adding a reply: %j", async note => {
    const ticket = seedTicket();
    const before = structuredClone(ticket);
    const response = await PUT(updateRequest({
      ticketNumber: ticket.ticketNumber, expectedUpdatedAt: ticket.updatedAt, status: "closed",
      reply: "Must not be added", note,
    }));
    expect(response.status).toBe(400);
    expect(getSupportTicket(ticket.ticketNumber)).toEqual(before);
  });

  it("requires the displayed version and rejects a stale decision without partial edits", async () => {
    const ticket = seedTicket();
    const expectedUpdatedAt = ticket.updatedAt;
    expect((await PUT(updateRequest({ ticketNumber: ticket.ticketNumber, status: "closed" }))).status).toBe(400);
    const first = await PUT(updateRequest({ ticketNumber: ticket.ticketNumber, expectedUpdatedAt, note: "Fresh note" }));
    expect(first.status).toBe(200);
    const changed = structuredClone(getSupportTicket(ticket.ticketNumber));
    const stale = await PUT(updateRequest({
      ticketNumber: ticket.ticketNumber, expectedUpdatedAt, reply: "Stale reply", status: "closed",
    }));
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe("conflict");
    expect(getSupportTicket(ticket.ticketNumber)).toEqual(changed);
  });

  it("returns controlled private 503 responses for storage failures without accepting edits", async () => {
    const ticket = seedTicket();
    const before = structuredClone(ticket);
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://support-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Unavailable", { status: 503 })));
    for (const response of [
      await GET(authedRequest("http://localhost/api/admin/tickets")),
      await GET(authedRequest("http://localhost/api/admin/tickets?ticketNumber=" + ticket.ticketNumber)),
      await PUT(updateRequest({ ticketNumber: ticket.ticketNumber, expectedUpdatedAt: ticket.updatedAt, status: "closed" })),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
      expect(response.headers.get("retry-after")).toBe("5");
    }
    expect(getSupportTicket(ticket.ticketNumber)).toEqual(before);
  });

});

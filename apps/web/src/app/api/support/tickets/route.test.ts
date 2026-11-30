import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { addSupportTicketNote, addSupportTicketReply, createSupportTicket, getSupportTicket } from "@/lib/support/ticket-store";
import { GET, POST, PUT } from "./route";

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;
const NO_STORE = "private, no-store, max-age=0";

function clearSupportStore() {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.__jfp_support_ticket_store__;
}

function makeRequest(url: string, init?: NextRequestInit): NextRequest {
  return new NextRequest(url, init);
}

async function createTicket(ip = "198.51.100.10") {
  const response = await POST(
    makeRequest("http://localhost/api/support/tickets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": ip,
      },
      body: JSON.stringify({
        name: "Alice Tester",
        email: "alice@example.com",
        subject: "Need help with prompt usage",
        message: "I need help understanding the best way to use this prompt in daily workflows.",
        category: "technical",
        priority: "normal",
      }),
    })
  );

  const payload = await response.json();
  return { response, payload } as const;
}

describe("/api/support/tickets", () => {
  beforeEach(() => {
    clearSupportStore();
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("returns 400 when POST receives valid JSON that is not an object", async () => {
    const response = await POST(
      makeRequest("http://localhost/api/support/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(null),
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
  });

  it("marks ticket creation responses as no-store", async () => {
    const { response, payload } = await createTicket("198.51.100.13");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    expect(payload.ticket.accessToken).toEqual(expect.any(String));
  });

  it("returns 400 when PUT receives valid JSON that is not an object", async () => {
    const response = await PUT(
      makeRequest("http://localhost/api/support/tickets", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(null),
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
  });

  it("does not let unauthenticated attempts consume per-ticket reply quota", async () => {
    const { response, payload } = await createTicket("198.51.100.11");
    expect(response.status).toBe(200);

    const ticketNumber = payload.ticket.ticketNumber as string;
    const ticketToken = payload.ticket.accessToken as string;

    for (let i = 0; i < 15; i += 1) {
      const badReply = await PUT(
        makeRequest("http://localhost/api/support/tickets", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.50",
          },
          body: JSON.stringify({
            ticketNumber,
            ticketToken: "invalid-token",
            message: `Bad auth attempt ${i}`,
          }),
        })
      );

      expect(badReply.status).toBe(404);
    }

    const legitReply = await PUT(
      makeRequest("http://localhost/api/support/tickets", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.51",
        },
        body: JSON.stringify({
          ticketNumber,
          ticketToken,
          message: "Following up with valid credentials after failed attempts.",
        }),
      })
    );

    const legitPayload = await legitReply.json();
    expect(legitReply.status).toBe(200);
    expect(legitPayload.success).toBe(true);
  });

  it("still enforces per-ticket reply throttling for authenticated clients", async () => {
    const { response, payload } = await createTicket("198.51.100.12");
    expect(response.status).toBe(200);

    const ticketNumber = payload.ticket.ticketNumber as string;
    const ticketToken = payload.ticket.accessToken as string;

    for (let i = 0; i < 15; i += 1) {
      const reply = await PUT(
        makeRequest("http://localhost/api/support/tickets", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.60",
          },
          body: JSON.stringify({
            ticketNumber,
            ticketToken,
            message: `Legit reply ${i}`,
          }),
        })
      );

      expect(reply.status).toBe(200);
    }

    const limitedReply = await PUT(
      makeRequest("http://localhost/api/support/tickets", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.60",
        },
        body: JSON.stringify({
          ticketNumber,
          ticketToken,
          message: "This reply should exceed the per-ticket quota.",
        }),
      })
    );

    const limitedPayload = await limitedReply.json();
    expect(limitedReply.status).toBe(429);
    expect(limitedPayload.error).toContain("Too many replies");
  });

  it("shows only customer-visible messages and never returns internal notes or the access token", async () => {
    const ticket = createSupportTicket({
      name: "Reader", email: "reader@example.com", subject: "A private ticket", message: "Original message",
      category: "technical", priority: "normal",
    });
    addSupportTicketNote({ ticketNumber: ticket.ticketNumber, author: "support", body: "Private note" });
    addSupportTicketReply({ ticketNumber: ticket.ticketNumber, author: "support", body: "Private reply", internal: true });
    addSupportTicketReply({ ticketNumber: ticket.ticketNumber, author: "support", body: "Visible reply" });
    const response = await GET(makeRequest("http://localhost/api/support/tickets?" + new URLSearchParams({
      ticketNumber: ticket.ticketNumber, ticketToken: ticket.accessToken,
    })));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    const body = await response.json();
    expect(body.ticket.messages.map((message: { body: string }) => message.body)).toEqual(["Original message", "Visible reply"]);
    expect(body.ticket).not.toHaveProperty("notes");
    expect(body.ticket).not.toHaveProperty("accessToken");
    expect(body.ticket).not.toHaveProperty("email");
    const rejected = await GET(makeRequest("http://localhost/api/support/tickets?ticketNumber=" + ticket.ticketNumber + "&ticketToken=invalid"));
    expect(rejected.status).toBe(404);
  });

  it("preserves line breaks and code indentation in a customer reply", async () => {
    const ticket = createSupportTicket({
      name: "Reader", email: "reader@example.com", subject: "CLI failure", message: "Original message",
      category: "technical", priority: "normal",
    });
    const message = "Steps to reproduce:\n\n1. Open a terminal\n2. Run:\n    jfp refresh";
    const response = await PUT(makeRequest("http://localhost/api/support/tickets", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketNumber: ticket.ticketNumber, ticketToken: ticket.accessToken, message }),
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ticket.messages.at(-1).body).toBe(message);
    expect(body.ticket).not.toHaveProperty("accessToken");
  });

  it("does not claim successful receipt when production persistence is unconfigured", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { response, payload } = await createTicket("198.51.100.14");
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe(NO_STORE);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(payload).not.toHaveProperty("ticket");
  });

  it("returns private storage errors instead of reading or editing unrelated local tickets", async () => {
    const ticket = createSupportTicket({
      name: "Reader", email: "reader@example.com", subject: "CLI failure", message: "Original message",
      category: "technical", priority: "normal",
    });
    const before = structuredClone(ticket);
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://support-redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Unavailable", { status: 503 })));
    const responses = [
      await GET(makeRequest("http://localhost/api/support/tickets?" + new URLSearchParams({
        ticketNumber: ticket.ticketNumber, ticketToken: ticket.accessToken,
      }))),
      await PUT(makeRequest("http://localhost/api/support/tickets", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketNumber: ticket.ticketNumber, ticketToken: ticket.accessToken, message: "Must not be accepted" }),
      })),
    ];
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe(NO_STORE);
      expect(response.headers.get("retry-after")).toBe("5");
    }
    expect(getSupportTicket(ticket.ticketNumber)).toEqual(before);
  });

});

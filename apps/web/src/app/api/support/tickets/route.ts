import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { timingSafeEqual } from "crypto";
import {
  SUPPORT_EMAIL,
  isSupportCategory,
  isSupportPriority,
} from "@/lib/support/tickets";
import { createSupportTicketRepository } from "@/lib/support/ticket-repository";
import { withSupportStore } from "@/lib/support/ticket-http";
import { checkContentForSpam } from "@/lib/moderation/spam-check";
import { createRateLimiter, checkMultipleLimits, getTrustedClientIp } from "@/lib/rate-limit";

/** Constant-time token comparison to prevent timing attacks */
function safeTokenEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  const maxLen = Math.max(aBuf.length, bBuf.length);
  const paddedA = Buffer.alloc(maxLen);
  const paddedB = Buffer.alloc(maxLen);
  aBuf.copy(paddedA);
  bBuf.copy(paddedB);
  const equal = timingSafeEqual(paddedA, paddedB);
  return equal && aBuf.length === bBuf.length;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME_LENGTH = 80;
const MAX_SUBJECT_LENGTH = 140;
const MAX_MESSAGE_LENGTH = 2000;

// Configured Redis shares both quotas and ticket state across serverless workers.
const ipRateLimiter = createRateLimiter({
  name: "support-ip",
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  maxRequests: 5,
});

const emailRateLimiter = createRateLimiter({
  name: "support-email",
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  maxRequests: 5,
});

const lookupRateLimiter = createRateLimiter({
  name: "support-lookup-ip",
  windowMs: 15 * 60 * 1000, // 15 minutes
  maxRequests: 40,
});

const replyIpRateLimiter = createRateLimiter({
  name: "support-reply-ip",
  windowMs: 60 * 60 * 1000, // 1 hour
  maxRequests: 20,
});

const replyTicketRateLimiter = createRateLimiter({
  name: "support-reply-ticket",
  windowMs: 60 * 60 * 1000, // 1 hour
  maxRequests: 15,
});

const NO_STORE_VALUE = "no-store, max-age=0";

function normalizeText(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function noStoreJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", NO_STORE_VALUE);
  return response;
}

function noStoreRateLimitJson(body: unknown, retryAfterSeconds: number) {
  const response = noStoreJson(body, { status: 429 });
  response.headers.set("Retry-After", retryAfterSeconds.toString());
  return response;
}

async function createTicket(request: NextRequest) {
  let payload: Record<string, unknown>;

  try {
    const parsed = await request.json();
    if (!isJsonObject(parsed)) {
      return noStoreJson({ error: "Invalid JSON body." }, { status: 400 });
    }
    payload = parsed;
  } catch {
    return noStoreJson({ error: "Invalid JSON body." }, { status: 400 });
  }

  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const subject = typeof payload.subject === "string" ? normalizeText(payload.subject) : "";
  const message = typeof payload.message === "string" ? payload.message.trim() : "";
  const category = typeof payload.category === "string" ? payload.category : "";
  const priority = typeof payload.priority === "string" ? payload.priority : "";
  const honeypot = typeof payload.company === "string" ? payload.company.trim() : undefined;

  if (honeypot) {
    return noStoreJson({ error: "Spam detected." }, { status: 400 });
  }

  if (!name || !email || !subject || !message) {
    return noStoreJson({ error: "Missing required fields." }, { status: 400 });
  }

  if (name.length > MAX_NAME_LENGTH) {
    return noStoreJson({ error: `Name must be ${MAX_NAME_LENGTH} characters or fewer.` }, { status: 400 });
  }

  if (email.length > 254 || !EMAIL_REGEX.test(email)) {
    return noStoreJson({ error: "Enter a valid email address." }, { status: 400 });
  }

  if (subject.length > MAX_SUBJECT_LENGTH) {
    return noStoreJson(
      { error: `Subject must be ${MAX_SUBJECT_LENGTH} characters or fewer.` },
      { status: 400 }
    );
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    return noStoreJson(
      { error: `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.` },
      { status: 400 }
    );
  }

  const rateLimitResult = await checkMultipleLimits([
    { limiter: ipRateLimiter, key: `ip:${getTrustedClientIp(request)}` },
    { limiter: emailRateLimiter, key: `email:${email}` },
  ]);

  if (rateLimitResult.backendUnavailable) {
    return noStoreJson({ error: "Support requests are temporarily unavailable." }, { status: 503, headers: { "Retry-After": "5" } });
  }
  if (!rateLimitResult.allowed) {
    return noStoreRateLimitJson(
      { error: "Support request limit reached. Please try again later." },
      rateLimitResult.retryAfterSeconds
    );
  }

  if (!isSupportCategory(category) || !isSupportPriority(priority)) {
    return noStoreJson({ error: "Invalid category or priority." }, { status: 400 });
  }

  const spamCheck = checkContentForSpam(`${subject}\n\n${message}`);
  if (spamCheck.isSpam) {
    return noStoreJson(
      {
        error: "Your message was flagged as potential spam. Please remove links or excessive formatting and try again.",
        reasons: spamCheck.reasons,
      },
      { status: 400 }
    );
  }

  const ticket = await createSupportTicketRepository().create({
    name,
    email,
    subject,
    message,
    category,
    priority,
    status: spamCheck.requiresReview ? "pending" : "open",
    reviewNote: spamCheck.requiresReview
      ? `Auto-flagged for review (${Math.round(spamCheck.confidence * 100)}% confidence): ${spamCheck.reasons.join("; ")}`
      : undefined,
  });

  return noStoreJson({
    success: true,
    ticket: {
      ticketNumber: ticket.ticketNumber,
      accessToken: ticket.accessToken,
      status: ticket.status,
      category: ticket.category,
      priority: ticket.priority,
      createdAt: ticket.createdAt,
      supportEmail: SUPPORT_EMAIL,
    },
    reviewRequired: spamCheck.requiresReview,
    message: "Support request received.",
  });
}

async function getTicket(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const ticketNumber = searchParams.get("ticketNumber")?.trim().toUpperCase() ?? "";
  const ticketToken = searchParams.get("ticketToken")?.trim() ?? "";

  const lookupLimit = await lookupRateLimiter.check(`ip:${getTrustedClientIp(request)}`);
  if (lookupLimit.backendUnavailable) {
    return noStoreJson({ error: "Ticket lookup is temporarily unavailable." }, { status: 503, headers: { "Retry-After": "5" } });
  }
  if (!lookupLimit.allowed) {
    return noStoreRateLimitJson(
      { error: "Too many lookup requests. Please try again later." },
      lookupLimit.retryAfterSeconds
    );
  }

  if (!ticketNumber || !ticketToken) {
    return noStoreJson(
      { error: "ticketNumber and ticketToken are required." },
      { status: 400 }
    );
  }

  if (ticketNumber.length > 80 || ticketToken.length > 128) {
    return noStoreJson({ error: "Ticket not found." }, { status: 404 });
  }
  const ticket = await createSupportTicketRepository().get(ticketNumber);
  if (!ticket || !safeTokenEqual(ticket.accessToken, ticketToken)) {
    return noStoreJson({ error: "Ticket not found." }, { status: 404 });
  }

  return noStoreJson(
    {
      ticket: {
        ticketNumber: ticket.ticketNumber,
        status: ticket.status,
        category: ticket.category,
        priority: ticket.priority,
        subject: ticket.subject,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        messages: ticket.messages.filter((msg) => !msg.internal),
      },
    }
  );
}

async function replyToTicket(request: NextRequest) {
  let payload: Record<string, unknown>;

  try {
    const parsed = await request.json();
    if (!isJsonObject(parsed)) {
      return noStoreJson({ error: "Invalid JSON body." }, { status: 400 });
    }
    payload = parsed;
  } catch {
    return noStoreJson({ error: "Invalid JSON body." }, { status: 400 });
  }

  const ticketNumber = typeof payload.ticketNumber === "string" ? payload.ticketNumber.trim().toUpperCase() : "";
  const ticketToken = typeof payload.ticketToken === "string" ? payload.ticketToken.trim() : "";
  const message = typeof payload.message === "string" ? payload.message.trim() : "";

  if (!ticketNumber || !ticketToken || !message) {
    return noStoreJson(
      { error: "Missing required fields." },
      { status: 400 }
    );
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    return noStoreJson(
      { error: `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.` },
      { status: 400 }
    );
  }

  if (ticketNumber.length > 80 || ticketToken.length > 128) {
    return noStoreJson({ error: "Ticket not found." }, { status: 404 });
  }

  // Authenticate before rate limiting to avoid leaking ticket existence
  // via rate limit bucket consumption on unauthenticated requests.
  const repository = createSupportTicketRepository();
  const ticket = await repository.get(ticketNumber);
  if (!ticket || !safeTokenEqual(ticket.accessToken, ticketToken)) {
    return noStoreJson({ error: "Ticket not found." }, { status: 404 });
  }

  if (ticket.status === "closed") {
    return noStoreJson({ error: "This ticket is closed." }, { status: 400 });
  }

  const clientIp = getTrustedClientIp(request);
  const ipReplyLimit = await replyIpRateLimiter.check(`ip:${clientIp}`);
  if (ipReplyLimit.backendUnavailable) {
    return noStoreJson({ error: "Ticket replies are temporarily unavailable." }, { status: 503, headers: { "Retry-After": "5" } });
  }
  if (!ipReplyLimit.allowed) {
    return noStoreRateLimitJson(
      { error: "Too many replies. Please try again later." },
      ipReplyLimit.retryAfterSeconds
    );
  }

  // Apply per-ticket throttling only after the request is authenticated.
  const ticketReplyLimit = await replyTicketRateLimiter.check(`ticket:${ticketNumber}`);
  if (ticketReplyLimit.backendUnavailable) {
    return noStoreJson({ error: "Ticket replies are temporarily unavailable." }, { status: 503, headers: { "Retry-After": "5" } });
  }
  if (!ticketReplyLimit.allowed) {
    return noStoreRateLimitJson(
      { error: "Too many replies. Please try again later." },
      ticketReplyLimit.retryAfterSeconds
    );
  }

  const spamCheck = checkContentForSpam(message);
  if (spamCheck.isSpam) {
    return noStoreJson(
      {
        error: "Your message was flagged as potential spam. Please remove links or excessive formatting and try again.",
        reasons: spamCheck.reasons,
      },
      { status: 400 }
    );
  }

  const result = await repository.mutate({
    ticketNumber,
    actor: "user",
    accessToken: ticketToken,
    reply: message,
    note: spamCheck.requiresReview
      ? `Reply auto-flagged for review (${Math.round(spamCheck.confidence * 100)}% confidence): ${spamCheck.reasons.join("; ")}`
      : undefined,
  });
  if (result.outcome === "not_found") {
    return noStoreJson({ error: "Ticket not found." }, { status: 404 });
  }
  if (result.outcome === "closed") {
    return noStoreJson({ error: "This ticket is closed." }, { status: 400 });
  }
  if (result.outcome !== "updated") {
    return noStoreJson({ error: "This ticket has reached its conversation limit. Start a new ticket." }, { status: 409 });
  }
  const updated = result.ticket;

  return noStoreJson(
    {
      success: true,
      ticket: {
        ticketNumber: updated.ticketNumber,
        status: updated.status,
        updatedAt: updated.updatedAt,
        messages: updated.messages.filter((msg) => !msg.internal),
      },
    }
  );
}

export const POST = withSupportStore(createTicket);
export const GET = withSupportStore(getTicket);
export const PUT = withSupportStore(replyToTicket);

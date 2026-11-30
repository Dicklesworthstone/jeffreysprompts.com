import { NextResponse, type NextRequest } from "next/server";
import { checkAdminPermission } from "@/lib/admin/permissions";
import {
  SUPPORT_STATUSES, SUPPORT_CATEGORIES, SUPPORT_PRIORITIES,
  isSupportStatus, isSupportCategory, isSupportPriority,
} from "@/lib/support/tickets";
import {
  adminSupportTicket, createSupportTicketRepository,
} from "@/lib/support/ticket-repository";
import { withSupportStore } from "@/lib/support/ticket-http";

const MAX_MESSAGE_LENGTH = 2000;
function adminJson(body: unknown, init?: ResponseInit) {
  return NextResponse.json(body, init);
}
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const GET = withSupportStore(async (request: NextRequest) => {
  const auth = checkAdminPermission(request, "support.view");
  if (!auth.ok) {
    const status = auth.reason === "unauthorized" ? 401 : 403;
    return adminJson({ error: auth.reason ?? "forbidden" }, { status });
  }
  const canManage = checkAdminPermission(request, "support.manage").ok;
  const searchParams = request.nextUrl.searchParams;
  const repository = createSupportTicketRepository();
  if (searchParams.has("ticketNumber")) {
    const number = searchParams.get("ticketNumber")?.trim().toUpperCase() ?? "";
    if (!number || number.length > 80) return adminJson({ error: "Invalid ticket number." }, { status: 400 });
    const ticket = await repository.get(number);
    if (!ticket) return adminJson({ error: "Ticket not found." }, { status: 404 });
    return adminJson({ ticket: adminSupportTicket(ticket), canManage });
  }

  const status = searchParams.get("status") ?? "all";
  const category = searchParams.get("category") ?? "all";
  const priority = searchParams.get("priority") ?? "all";
  const search = searchParams.get("search") ?? "";
  if (search.length > 200) return adminJson({ error: "Search must be 200 characters or fewer." }, { status: 400 });
  const result = await repository.list({
    status: isSupportStatus(status) ? status : "all",
    category: isSupportCategory(category) ? category : "all",
    priority: isSupportPriority(priority) ? priority : "all",
    search,
    page: Number(searchParams.get("page") ?? "1"),
    limit: Number(searchParams.get("limit") ?? "20"),
  });
  return adminJson({
    ...result, canManage,
    filters: { statuses: SUPPORT_STATUSES, categories: SUPPORT_CATEGORIES, priorities: SUPPORT_PRIORITIES },
  });
});

export const PUT = withSupportStore(async (request: NextRequest) => {
  const auth = checkAdminPermission(request, "support.manage");
  if (!auth.ok) {
    const status = auth.reason === "unauthorized" ? 401 : 403;
    return adminJson({ error: auth.reason ?? "forbidden" }, { status });
  }

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!isJsonObject(parsed)) return adminJson({ error: "Invalid JSON body." }, { status: 400 });
    payload = parsed;
  } catch {
    return adminJson({ error: "Invalid JSON body." }, { status: 400 });
  }
  const ticketNumber = typeof payload.ticketNumber === "string" ? payload.ticketNumber.trim().toUpperCase() : "";
  if (!ticketNumber || ticketNumber.length > 80) return adminJson({ error: "ticketNumber is required." }, { status: 400 });

  // Validate the entire edit before touching storage. A malformed note must
  // never leave a status change or a reply committed by itself.
  if (payload.status !== undefined && (typeof payload.status !== "string" || !isSupportStatus(payload.status))) {
    return adminJson({ error: "Invalid status." }, { status: 400 });
  }
  for (const field of ["reply", "note"] as const) {
    if (payload[field] !== undefined &&
        (typeof payload[field] !== "string" || !payload[field].trim() || payload[field].trim().length > MAX_MESSAGE_LENGTH)) {
      return adminJson({ error: field + " must contain between 1 and " + MAX_MESSAGE_LENGTH + " characters." }, { status: 400 });
    }
  }
  const reply = typeof payload.reply === "string" ? payload.reply.trim() : undefined;
  const note = typeof payload.note === "string" ? payload.note.trim() : undefined;
  const status = typeof payload.status === "string" && isSupportStatus(payload.status) ? payload.status : undefined;
  if (status === undefined && !reply && !note) {
    return adminJson({ error: "Choose a status, add a reply, or add an internal note." }, { status: 400 });
  }
  const expectedUpdatedAt = typeof payload.expectedUpdatedAt === "string" ? payload.expectedUpdatedAt : "";
  const expectedTime = Date.parse(expectedUpdatedAt);
  if (!Number.isFinite(expectedTime) || new Date(expectedTime).toISOString() !== expectedUpdatedAt) {
    return adminJson({ error: "Reload the ticket and include its expectedUpdatedAt value." }, { status: 400 });
  }

  const result = await createSupportTicketRepository().mutate({
    ticketNumber, actor: "support", expectedUpdatedAt, status, reply, note,
  });
  if (result.outcome === "not_found") return adminJson({ error: "Ticket not found." }, { status: 404 });
  if (result.outcome === "conflict") {
    return adminJson({ error: "Ticket changed. Reload before saving.", code: "conflict" }, { status: 409 });
  }
  if (result.outcome !== "updated") {
    return adminJson({ error: "This ticket has reached its conversation limit. Start a new ticket.", code: result.outcome }, { status: 409 });
  }
  return adminJson({ success: true, ticket: adminSupportTicket(result.ticket) });
});

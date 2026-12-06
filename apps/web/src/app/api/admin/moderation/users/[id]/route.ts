import { NextResponse, type NextRequest } from "next/server";
import { checkAdminPermission, PERMISSIONS } from "@/lib/admin/permissions";
import {
  createModerationRepository, moderationCommandSchema, moderationUserIdSchema,
  ModerationInputError, ModerationStoreUnavailableError, ModerationCapacityError, ModerationConflictError,
} from "@/lib/moderation/action-repository";

interface Context { params: Promise<{ id: string }> }

function json(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  return response;
}

function failure(error: unknown) {
  if (error instanceof ModerationInputError) return json({ error: "invalid_moderation_request", message: error.message }, { status: 400 });
  if (error instanceof ModerationCapacityError || error instanceof ModerationConflictError) {
    return json({ error: "moderation_conflict", message: error.message }, { status: 409 });
  }
  if (error instanceof ModerationStoreUnavailableError) return json({ error: "moderation_unavailable", message: error.message }, {
    status: 503, headers: { "Retry-After": "5" },
  });
  return json({ error: "internal_error", message: "Unable to load or update moderation." }, { status: 500 });
}

/** Inspect a signed-cookie identity seen on a review/report; no account is created. */
export async function GET(request: NextRequest, context: Context) {
  const auth = checkAdminPermission(request, "users.view");
  if (!auth.ok) return json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const parsed = moderationUserIdSchema.safeParse((await context.params).id);
  if (!parsed.success) return json({ error: "invalid_visitor_id" }, { status: 400 });
  try {
    const state = await createModerationRepository().state(parsed.data);
    return json({ success: true, ...state, permissions: { canModerate: PERMISSIONS["users.suspend"].includes(auth.role) } });
  } catch (error) { return failure(error); }
}

/** Create a restriction or reverse one action without lifting unrelated restrictions. */
export async function POST(request: NextRequest, context: Context) {
  const auth = checkAdminPermission(request, "users.suspend");
  if (!auth.ok) return json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const parsedId = moderationUserIdSchema.safeParse((await context.params).id);
  if (!parsedId.success) return json({ error: "invalid_visitor_id" }, { status: 400 });

  let body: unknown;
  try { body = await request.json(); }
  catch { return json({ error: "invalid_json", message: "Provide a valid JSON body." }, { status: 400 }); }
  const parsed = moderationCommandSchema.safeParse(body);
  if (!parsed.success) return json({ error: "invalid_moderation_request", message: parsed.error.issues[0]?.message ?? "Invalid moderation request." }, { status: 400 });

  try {
    const repository = createModerationRepository();
    const userId = parsedId.data;
    const command = parsed.data;
    const action = "action" in command
      ? await repository.reverse({ actionId: command.actionId, userId, reversedBy: auth.role, reason: command.reason })
      : await repository.create({ ...command, userId, performedBy: auth.role });
    if (!action) return json({ error: "not_found", message: "That action does not belong to this visitor." }, { status: 404 });
    return json({ success: true, action, ...(await repository.state(userId)) }, { status: "action" in command ? 200 : 201 });
  } catch (error) { return failure(error); }
}

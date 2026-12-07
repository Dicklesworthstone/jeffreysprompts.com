import { NextResponse, type NextRequest } from "next/server";
import { checkAdminPermission } from "@/lib/admin/permissions";
import { createRateLimiter, getTrustedClientIp } from "@/lib/rate-limit";
import { isDmcaStatus } from "@/lib/legal/dmca";
import {
  createDmcaRepository, DmcaCapacityError, DmcaConflictError,
  DmcaInputError, DmcaStoreUnavailableError,
} from "@/lib/legal/dmca-repository";

const dmcaRateLimiter = createRateLimiter({
  name: "dmca", windowMs: 60 * 60 * 1000, maxRequests: 10,
});
const MAX_BODY_BYTES = 32 * 1024;
class BodyTooLargeError extends Error {}

/** Notice evidence and contact information must never be cached or logged. */
function withDmcaStore(handler: (request: NextRequest) => Promise<NextResponse>) {
  return async (request: NextRequest): Promise<NextResponse> => {
    let response: NextResponse;
    try {
      response = await handler(request);
    } catch (error) {
      if (error instanceof DmcaStoreUnavailableError) {
        response = NextResponse.json({ error: error.message, code: "storage_unavailable" },
          { status: 503, headers: { "Retry-After": "5" } });
      } else if (error instanceof DmcaCapacityError) {
        response = NextResponse.json({ error: error.message, code: "storage_capacity" }, { status: 503 });
      } else if (error instanceof DmcaConflictError) {
        response = NextResponse.json({ error: error.message, code: "conflict" }, { status: 409 });
      } else if (error instanceof DmcaInputError) {
        response = NextResponse.json({ error: error.message }, { status: 400 });
      } else if (error instanceof BodyTooLargeError) {
        response = NextResponse.json({ error: "Request body is too large." }, { status: 413 });
      } else throw error;
    }
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
    return response;
  };
}

async function readPayload(request: NextRequest): Promise<Record<string, unknown>> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (declaredLength > MAX_BODY_BYTES) throw new BodyTooLargeError();
  const reader = request.body?.getReader();
  if (!reader) throw new DmcaInputError("Invalid JSON body.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new BodyTooLargeError();
      }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new DmcaInputError("Invalid JSON body."); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DmcaInputError("A JSON object is required.");
  }
  return payload as Record<string, unknown>;
}

function stringValue(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function signatureDate(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 64) throw new DmcaInputError("Invalid signature date.");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new DmcaInputError("Invalid signature date.");
  return parsed.toISOString();
}
function normalizeUrl(value: unknown, required = false): string | null {
  if (!required && (value === undefined || value === null || value === "")) return null;
  const raw = stringValue(value);
  if (!raw || raw.length > 500) throw new DmcaInputError("Invalid URL.");
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.toString().length > 500) throw new Error("Invalid URL");
    return url.toString();
  } catch { throw new DmcaInputError("Invalid URL."); }
}

export const POST = withDmcaStore(async (request: NextRequest) => {
  const rateLimit = await dmcaRateLimiter.check(getTrustedClientIp(request));
  if (!rateLimit.allowed) {
    if (rateLimit.backendUnavailable) throw new DmcaStoreUnavailableError();
    return NextResponse.json(
      { error: "Too many requests", message: "You have exceeded the maximum number of DMCA requests." },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
    );
  }
  const payload = await readPayload(request);
  const mode = payload.type ?? "request";
  const repository = createDmcaRepository();
  if (mode === "counter") {
    const updated = await repository.submitCounterNotice({
      requestId: stringValue(payload.requestId), name: stringValue(payload.name),
      email: stringValue(payload.email), address: stringValue(payload.address),
      statement: stringValue(payload.statement), signature: stringValue(payload.signature),
      signatureDate: signatureDate(payload.signatureDate),
    });
    if (!updated) return NextResponse.json({ error: "Request not found." }, { status: 404 });
    return NextResponse.json({ success: true, requestId: updated.id, status: updated.status });
  }
  if (mode !== "request") throw new DmcaInputError("Invalid request type.");
  if (payload.goodFaithStatement !== true || payload.accuracyStatement !== true || payload.ownershipStatement !== true) {
    throw new DmcaInputError("All legal attestations must be accepted.");
  }
  const record = await repository.create({
    claimantName: stringValue(payload.claimantName), claimantEmail: stringValue(payload.claimantEmail),
    claimantAddress: stringValue(payload.claimantAddress),
    copyrightedWorkDescription: stringValue(payload.copyrightedWorkDescription),
    copyrightedWorkUrl: normalizeUrl(payload.copyrightedWorkUrl),
    infringingContentUrl: normalizeUrl(payload.infringingContentUrl, true)!,
    signature: stringValue(payload.signature),
    signatureDate: signatureDate(payload.signatureDate) ?? new Date().toISOString(),
  });
  return NextResponse.json({ success: true, requestId: record.id, status: record.status, signatureDate: record.signatureDate });
});

export const GET = withDmcaStore(async (request: NextRequest) => {
  const auth = checkAdminPermission(request, "content.view_reported");
  if (!auth.ok) return NextResponse.json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const params = request.nextUrl.searchParams;
  const status = params.get("status") ?? "all";
  const parsedPage = Number(params.get("page") ?? "1");
  const parsedLimit = Number(params.get("limit") ?? "20");
  const result = await createDmcaRepository().query({
    status: status === "all" || isDmcaStatus(status) ? status : "all",
    search: params.get("search") ?? "",
    page: Number.isFinite(parsedPage) ? Math.max(1, Math.floor(parsedPage)) : 1,
    limit: Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, Math.floor(parsedLimit))) : 20,
  });
  return NextResponse.json({ ...result, canModerate: checkAdminPermission(request, "content.moderate").ok });
});

export const PUT = withDmcaStore(async (request: NextRequest) => {
  const auth = checkAdminPermission(request, "content.moderate");
  if (!auth.ok) return NextResponse.json({ error: auth.reason ?? "forbidden" }, { status: auth.reason === "unauthorized" ? 401 : 403 });
  const payload = await readPayload(request);
  const status = stringValue(payload.status);
  if (!isDmcaStatus(status)) throw new DmcaInputError("Invalid status value.");
  if (payload.reviewNotes !== undefined && payload.reviewNotes !== null && typeof payload.reviewNotes !== "string") {
    throw new DmcaInputError("Invalid review notes.");
  }
  const updated = await createDmcaRepository().review({
    requestId: stringValue(payload.requestId), status,
    expectedUpdatedAt: stringValue(payload.expectedUpdatedAt),
    resolvedBy: auth.role, reviewNotes: payload.reviewNotes as string | null | undefined,
  });
  if (!updated) return NextResponse.json({ error: "DMCA request not found." }, { status: 404 });
  return NextResponse.json({ success: true, request: updated });
});

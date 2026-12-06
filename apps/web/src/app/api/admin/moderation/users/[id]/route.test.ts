/** @vitest-environment node */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createModerationRepository, enforceUserAccess } from "@/lib/moderation/action-repository";
import { GET, POST } from "./route";

const visitor = "646f8690-047f-4d31-aec3-adac319de755";
const context = (id = visitor) => ({ params: Promise.resolve({ id }) });
function request(method = "GET", body?: unknown, token: string | null = "admin-secret") {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", "Bearer " + token);
  return new NextRequest("http://localhost/api/admin/moderation/users/" + visitor, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
beforeEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_moderation_action_store__;
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("JFP_ADMIN_TOKEN", "admin-secret");
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("administrator moderation of anonymous visitors", () => {
  it("requires administrator credentials before exposing history or creating restrictions", async () => {
    const responses = await Promise.all([
      GET(request("GET", undefined, null), context()),
      POST(request("POST", { actionType: "ban", reason: "spam" }, "wrong"), context()),
    ]);
    expect(responses.map(response => response.status)).toEqual([401, 401]);
    for (const response of responses) expect(response.headers.get("cache-control")).toContain("no-store");
    expect((await createModerationRepository({}).state(visitor)).actions).toHaveLength(0);
  });

  it("lets support inspect restrictions without granting authority to suspend visitors", async () => {
    vi.stubEnv("JFP_ADMIN_ROLE", "support");
    const read = await GET(request(), context());
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ userId: visitor, status: { status: "active" }, actions: [], permissions: { canModerate: false } });
    const write = request("POST", { actionType: "ban", reason: "spam" });
    write.headers.set("x-jfp-admin-role", "super_admin");
    expect((await POST(write, context())).status).toBe(403);
  });

  it("creates, enforces and reverses a real signed-cookie identity's restriction", async () => {
    const created = await POST(request("POST", {
      actionType: "ban", reason: "spam", details: "Repeated spam", internalNotes: "Examined reports",
    }), context());
    expect(created.status).toBe(201);
    const payload = await created.json();
    expect(payload).toMatchObject({
      success: true, userId: visitor, status: { status: "banned" },
      action: { userId: visitor, performedBy: "admin", internalNotes: "Examined reports" },
    });
    expect(await enforceUserAccess(visitor)).toMatchObject({ allowed: false, status: { status: "banned" } });
    const reversed = await POST(request("POST", { action: "reverse", actionId: payload.action.id, reason: "Reviewed new evidence" }), context());
    expect(reversed.status).toBe(200);
    expect(await reversed.json()).toMatchObject({
      status: { status: "active" },
      actions: [expect.objectContaining({ reversedBy: "admin", reversalReason: "Reviewed new evidence" })],
    });
    expect(await enforceUserAccess(visitor)).toMatchObject({ allowed: true });
  });

  it("does not reverse another visitor's restriction through the wrong target URL", async () => {
    const repository = createModerationRepository({});
    const ban = await repository.create({ userId: "other-visitor", actionType: "ban", reason: "spam", performedBy: "admin" });
    const response = await POST(request("POST", { action: "reverse", actionId: ban.id }), context());
    expect(response.status).toBe(404);
    expect((await repository.state("other-visitor")).status.status).toBe("banned");
  });

  it.each([
    { actionType: "suspension", reason: "spam" },
    { actionType: "suspension", reason: "spam", durationDays: -7 },
    { actionType: "suspension", reason: "spam", durationDays: "7" },
    { actionType: "ban", reason: "spam", performedBy: "victim" },
    { actionType: "ban", reason: "spam", userId: "another-visitor" },
    { actionType: "ban", reason: "spam", expiresAt: "2030-01-01" },
    { action: "reverse", actionId: "unknown" }, null,
  ])("rejects malformed or actor-controlled commands: %j", async body => {
    expect((await POST(request("POST", body), context())).status).toBe(400);
    expect((await createModerationRepository({}).state(visitor)).actions).toHaveLength(0);
  });

  it("rejects malformed JSON and visitor IDs without creating records", async () => {
    const invalidJson = new NextRequest("http://localhost/api/admin/moderation/users/" + visitor, {
      method: "POST", headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" }, body: "{broken",
    });
    expect((await POST(invalidJson, context())).status).toBe(400);
    expect((await GET(request(), context(" surrounded "))).status).toBe(400);
    expect((await GET(request(), context("x".repeat(201)))).status).toBe(400);
  });

  it("fails closed when production storage is unavailable", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const responses = await Promise.all([
      GET(request(), context()),
      POST(request("POST", { actionType: "ban", reason: "spam" }), context()),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toMatchObject({ error: "moderation_unavailable" });
    }
  });
});

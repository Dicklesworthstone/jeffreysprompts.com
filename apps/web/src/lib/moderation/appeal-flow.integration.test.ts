/** @vitest-environment node */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as submit, GET as publicStatus } from "@/app/api/appeals/route";
import { GET as adminDetail, PATCH as review } from "@/app/api/admin/appeals/[id]/route";
import { GET as adminQueue } from "@/app/api/admin/appeals/route";
import { createModerationRepository, enforceUserAccess } from "./action-repository";
import { createAppealRepository, getAppeal, getAppealByActionId } from "./appeal-repository";
import type { ModerationAppeal } from "./appeal-store";
import { createUserIdCookieValue, USER_ID_COOKIE_NAME } from "@/lib/user-id";

const visitor = "e13ba755-f8dc-4096-a275-7246b5fa8f72";
const explanation = "I believe the moderation decision missed relevant context. Please review my original contribution and let me explain the information that was intended.";
let ipSequence = 0;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
function publicRequest(body: unknown, identity: string | null = visitor) {
  const headers = new Headers({
    "Content-Type": "application/json",
    "x-vercel-forwarded-for": "198.18.2." + ++ipSequence,
  });
  const request = new NextRequest("http://localhost/api/appeals", { method: "POST", headers, body: JSON.stringify(body) });
  if (identity) request.cookies.set(USER_ID_COOKIE_NAME, createUserIdCookieValue(identity));
  return request;
}
function adminRequest(body?: unknown) {
  return new NextRequest("http://localhost/api/admin/appeals", {
    method: body === undefined ? "GET" : "PATCH",
    headers: { Authorization: "Bearer review-secret", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function seed() {
  const repository = createModerationRepository({});
  const action = await repository.create({
    userId: visitor, actionType: "ban", reason: "spam", performedBy: "admin",
    details: "Repeated unwanted submissions", internalNotes: "Private investigation notes",
  });
  const appeals = createAppealRepository({});
  const appeal = await appeals.create({
    actionId: action.id, actionCreatedAt: action.createdAt, userId: visitor,
    userEmail: "visitor@example.com", explanation,
  });
  return { repository, action, appeal, appeals };
}
function statusRequest(appeal: ModerationAppeal, token = appeal.accessToken) {
  return new NextRequest("http://localhost/api/appeals?appealId=" + appeal.id + "&appealToken=" + encodeURIComponent(token));
}

beforeEach(() => {
  const globals = globalThis as unknown as Record<string, unknown>;
  delete globals.__jfp_moderation_action_store__;
  delete globals.__jfp_moderation_appeal_store__;
  delete globals.__jfp_moderation_appeal_repository__;
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  vi.stubEnv("JFP_USER_ID_SECRET", "appeal-flow-private-test-key");
  vi.stubEnv("JFP_ADMIN_TOKEN", "review-secret");
  vi.stubEnv("JFP_ADMIN_ROLE", "admin");
  vi.stubEnv("JFP_ADMIN_DEV_BYPASS", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("appeals against enforced moderation actions", () => {
  it("allows a banned signed visitor to submit, track and receive an effective approved appeal", async () => {
    const repository = createModerationRepository({});
    const action = await repository.create({
      userId: visitor, actionType: "ban", reason: "spam", performedBy: "admin",
      internalNotes: "Only administrators should see this",
    });
    expect((await enforceUserAccess(visitor)).allowed).toBe(false);
    const submission = await submit(publicRequest({ actionId: action.id, userEmail: "visitor@example.com", explanation }));
    expect(submission.status).toBe(200);
    expect(submission.headers.get("cache-control")).toContain("no-store");
    const data = await submission.json();
    const appeal = (await getAppeal(data.appeal.id))!;
    expect(appeal.userId).toBe(visitor);
    expect(appeal.accessToken).toBe(data.appeal.accessToken);

    const status = await publicStatus(statusRequest(appeal));
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ appeal: { action: { actionType: "ban", reason: "spam" } } });
    const queue = await adminQueue(adminRequest());
    expect(await queue.json()).toMatchObject({ appeals: [expect.objectContaining({ action: expect.objectContaining({ id: action.id }) })] });

    const approved = await review(adminRequest({ status: "approved", reverseAction: true, adminResponse: "The new context resolves this concern." }), context(appeal.id));
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ actionReversed: true, appeal: { status: "approved", reviewedBy: "admin" } });
    expect((await enforceUserAccess(visitor)).allowed).toBe(true);
    expect((await repository.get(action.id))?.reversedBy).toBe("appeal:admin");
  });

  it("does not accept a submitted identity as ownership of another visitor's action", async () => {
    const repository = createModerationRepository({});
    const action = await repository.create({ userId: visitor, actionType: "ban", reason: "spam", performedBy: "admin" });
    const body = { actionId: action.id, userId: visitor, userEmail: "visitor@example.com", explanation };
    expect((await submit(publicRequest(body, null))).status).toBe(401);
    expect((await submit(publicRequest(body, "another-visitor"))).status).toBe(403);
    expect((await submit(publicRequest({ ...body, userId: "another-visitor" }))).status).toBe(403);
    expect(await getAppealByActionId(action.id)).toBeNull();
  });

  it("recovers an accepted submission on a signed-owner retry while preserving its original text and token", async () => {
    const { action, appeal } = await seed();
    const body = {
      actionId: action.id, userEmail: "updated@example.com",
      explanation: "This changed explanation should not replace the appeal that was already accepted for the original action.",
    };
    const retry = await submit(publicRequest(body));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ appeal: { id: appeal.id, accessToken: appeal.accessToken } });
    expect((await getAppeal(appeal.id))?.explanation).toBe(explanation);
    const foreign = await submit(publicRequest(body, "another-visitor"));
    expect(foreign.status).toBe(403);
    expect(JSON.stringify(await foreign.json())).not.toContain(appeal.accessToken);
  });

  it("recovers one tracking token when duplicate HTTP submissions race", async () => {
    const repository = createModerationRepository({});
    const action = await repository.create({ userId: visitor, actionType: "ban", reason: "spam", performedBy: "admin" });
    const body = { actionId: action.id, userEmail: "visitor@example.com", explanation };
    const responses = await Promise.all([submit(publicRequest(body)), submit(publicRequest(body))]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const payloads = await Promise.all(responses.map(response => response.json()));
    expect(payloads[0].appeal).toEqual(payloads[1].appeal);
    expect((await createAppealRepository({}).query({ status: "all" })).pagination.total).toBe(1);
  });

  it("does not expose private details without the appeal tracking token", async () => {
    const { appeal } = await seed();
    const denied = await publicStatus(statusRequest(appeal, "wrong-token"));
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: "Appeal not found." });
    const allowed = await publicStatus(statusRequest(appeal));
    expect(allowed.headers.get("cache-control")).toContain("no-store");
    const payload = await allowed.json();
    expect(payload.appeal.action).not.toHaveProperty("internalNotes");
    expect(payload.appeal).not.toHaveProperty("accessToken");
  });

  it("leaves an appeal pending when durable reversal is unavailable and permits a later retry", async () => {
    const { repository, action, appeal, appeals } = await seed();
    vi.stubEnv("NODE_ENV", "production");
    const command = { status: "approved", reverseAction: true, adminResponse: "Approved after reviewing context." };
    const unavailable = await review(adminRequest(command), context(appeal.id));
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("retry-after")).toBe("5");
    expect((await appeals.get(appeal.id))?.status).toBe("pending");
    expect((await repository.get(action.id))?.reversedAt).toBeNull();
    vi.stubEnv("NODE_ENV", "test");
    expect((await review(adminRequest(command), context(appeal.id))).status).toBe(200);
    expect((await appeals.get(appeal.id))?.status).toBe("approved");
    expect((await repository.get(action.id))?.reversedAt).toBeTruthy();
  });

  it("fails closed on public and administrator action reads while production storage is unavailable", async () => {
    const { appeal } = await seed();
    vi.stubEnv("NODE_ENV", "production");
    const responses = await Promise.all([
      publicStatus(statusRequest(appeal)),
      adminDetail(adminRequest(), context(appeal.id)),
      adminQueue(adminRequest()),
    ]);
    expect(responses.map(response => response.status)).toEqual([503, 503, 503]);
    for (const response of responses) expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("refuses to reverse or expose an action if an appeal's stored ownership does not match", async () => {
    const { action, appeal, repository } = await seed();
    const fields = (globalThis as unknown as { __jfp_moderation_appeal_repository__: Map<string, string> }).__jfp_moderation_appeal_repository__;
    const raw = JSON.parse(fields.get("appeal:" + appeal.id)!);
    raw.appeal.userId = "different-visitor";
    fields.set("appeal:" + appeal.id, JSON.stringify(raw));
    const response = await review(adminRequest({ status: "approved", reverseAction: true, adminResponse: "Review complete." }), context(appeal.id));
    expect(response.status).toBe(409);
    expect((await getAppeal(appeal.id))?.status).not.toBe("approved");
    expect((await repository.get(action.id))?.reversedAt).toBeNull();
    expect((await publicStatus(statusRequest(appeal))).status).toBe(503);
    expect((await adminDetail(adminRequest(), context(appeal.id))).status).toBe(503);
  });

  it("reverses only the appealed restriction and keeps unrelated active restrictions enforced", async () => {
    const { repository, action, appeal } = await seed();
    const other = await repository.create({ userId: visitor, actionType: "indefinite_suspension", reason: "harassment", performedBy: "admin" });
    const result = await review(adminRequest({ status: "approved", reverseAction: true, adminResponse: "This specific action was incorrect." }), context(appeal.id));
    expect(result.status).toBe(200);
    expect((await repository.get(action.id))?.reversedAt).toBeTruthy();
    expect((await repository.get(other.id))?.reversedAt).toBeNull();
    expect(await enforceUserAccess(visitor)).toMatchObject({ allowed: false, status: { actionId: other.id, status: "suspended" } });
  });

  it("lets a moderator review an appeal but requires suspension authority to lift its restriction", async () => {
    const { repository, action, appeal } = await seed();
    vi.stubEnv("JFP_ADMIN_ROLE", "moderator");
    const queue = await adminQueue(adminRequest());
    expect(await queue.json()).toMatchObject({ permissions: { canReverseAction: false } });
    const command = { status: "approved", reverseAction: true, adminResponse: "The appeal has merit." };
    const denied = await review(adminRequest(command), context(appeal.id));
    expect(denied.status).toBe(403);
    expect((await review(adminRequest({ resumeApproval: true }), context(appeal.id))).status).toBe(403);
    expect((await getAppeal(appeal.id))?.status).toBe("pending");
    expect((await repository.get(action.id))?.reversedAt).toBeNull();
    expect((await review(adminRequest({ status: "under_review" }), context(appeal.id))).status).toBe(200);
    expect((await getAppeal(appeal.id))?.status).toBe("under_review");
  });

  it("keeps the first reversal audit when an action was already lifted before approval", async () => {
    const { repository, action, appeal } = await seed();
    const original = await repository.reverse({ actionId: action.id, reversedBy: "first-admin", reason: "Independent review" });
    const result = await review(adminRequest({ status: "approved", reverseAction: true, adminResponse: "The appeal is now resolved." }), context(appeal.id));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ actionReversed: true });
    expect(await repository.get(action.id)).toEqual(original);
  });

  it("allows only one concurrent final decision while the action reversal is awaited", async () => {
    const { appeal } = await seed();
    const responses = await Promise.all([
      review(adminRequest({ status: "approved", reverseAction: true, adminResponse: "Context verified." }), context(appeal.id)),
      review(adminRequest({ status: "denied", reverseAction: false, adminResponse: "Original decision stands." }), context(appeal.id)),
    ]);
    expect(responses.filter(response => response.status === 200)).toHaveLength(1);
    expect(responses.some(response => response.status === 400 || response.status === 409)).toBe(true);
    const decision = (await getAppeal(appeal.id))!.status;
    expect((await enforceUserAccess(visitor)).allowed).toBe(decision === "approved");
  });
});

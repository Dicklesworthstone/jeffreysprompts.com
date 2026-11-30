/** @vitest-environment node */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getFeature, getFeatureComments, submitFeature } from "@/lib/roadmap/roadmap-store";
import { POST } from "./route";

function post(id: string, body: unknown) {
  return POST(new NextRequest("http://localhost/api/roadmap/" + id + "/comments", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).__jfp_roadmap_store__;
  vi.stubEnv("JFP_USER_ID_SECRET", "roadmap-comments-tests-secret-0123456789");
});
afterEach(() => { vi.unstubAllEnvs(); });

it("publishes a signed visitor's comment, ignores spoofed authorship, and updates its counter", async () => {
  const feature = submitFeature({ title: "Data export", description: "Export saved items." });
  const response = await post(feature.id, { content: "  Include folders.  ", userName: " Lee ",
    isOfficial: true, userId: "spoofed-account" });
  expect(response.status).toBe(201);
  expect(response.headers.get("set-cookie")).toBeTruthy();
  const { comment } = await response.json();
  expect(comment).toMatchObject({ content: "Include folders.", userName: "Lee", isOfficial: false });
  expect(comment.userId).not.toBe("spoofed-account");
  expect(getFeature(feature.id)?.commentCount).toBe(1);
  expect(getFeatureComments(feature.id)).toEqual([comment]);
});

it("rejects unknown features and invalid comments without incrementing counts", async () => {
  const feature = submitFeature({ title: "Edit history", description: "View changes." });
  expect((await post("invalid-id", { content: "Sounds good." })).status).toBe(404);
  expect((await post(feature.id, { content: "   " })).status).toBe(400);
  expect((await post(feature.id, { content: "x".repeat(2001) })).status).toBe(400);
  expect((await post(feature.id, { content: "Useful.", userName: {} })).status).toBe(400);
  expect(getFeature(feature.id)?.commentCount).toBe(0);
});

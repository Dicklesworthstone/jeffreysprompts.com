import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { createShareLink } from "@/lib/share-links/share-link-store";

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

function clearShareStore() {
  const globalStore = globalThis as unknown as Record<string, unknown>;
  globalStore.__jfp_share_link_store__ = undefined;
}

function makeRequest(url: string, init?: NextRequestInit): NextRequest {
  return new NextRequest(url, init);
}

describe("/api/share/[code]/verify", () => {
  beforeEach(() => {
    clearShareStore();
  });

  it("returns 400 when share code is missing", async () => {
    const request = makeRequest("http://localhost/api/share/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "anything" }),
    });

    const response = await POST(request, {
      params: Promise.resolve({ code: "   " }),
    });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("Missing share code.");
  });

  it("returns 400 for invalid JSON payload", async () => {
    const link = await createShareLink({
      contentType: "prompt",
      contentId: "idea-wizard",
      password: "secret-123",
    });

    const request = makeRequest(`http://localhost/api/share/${link.linkCode}/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "198.51.100.10",
      },
      body: "{",
    });

    const response = await POST(request, {
      params: Promise.resolve({ code: link.linkCode }),
    });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toBe("Invalid JSON body.");
  });

  it("returns 401 for incorrect passwords", async () => {
    const link = await createShareLink({
      contentType: "prompt",
      contentId: "idea-wizard",
      password: "right-password",
    });

    const request = makeRequest(`http://localhost/api/share/${link.linkCode}/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "198.51.100.11",
      },
      body: JSON.stringify({ password: "wrong-password" }),
    });

    const response = await POST(request, {
      params: Promise.resolve({ code: link.linkCode }),
    });
    const payload = await response.json();

    expect(response.status).toBe(401);
    expect(payload.error).toBe("Invalid password.");
  });

  it("returns link and content for correct passwords", async () => {
    const link = await createShareLink({
      contentType: "prompt",
      contentId: "idea-wizard",
      password: "correct-password",
    });

    const request = makeRequest(`http://localhost/api/share/${link.linkCode}/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "198.51.100.12",
      },
      body: JSON.stringify({ password: "correct-password" }),
    });

    const response = await POST(request, {
      params: Promise.resolve({ code: link.linkCode }),
    });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.link.code).toBe(link.linkCode);
    expect(payload.content.id).toBe("idea-wizard");
    expect(payload.link.viewCount).toBe(1);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("enforces rate limiting per ip + code and returns Retry-After", async () => {
    const link = await createShareLink({
      contentType: "prompt",
      contentId: "idea-wizard",
      password: "rate-limit-secret",
    });

    for (let i = 0; i < 5; i += 1) {
      const request = makeRequest(`http://localhost/api/share/${link.linkCode}/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "198.51.100.13",
        },
        body: JSON.stringify({ password: "wrong-password" }),
      });

      const response = await POST(request, {
        params: Promise.resolve({ code: link.linkCode }),
      });

      expect(response.status).toBe(401);
    }

    const limitedRequest = makeRequest(`http://localhost/api/share/${link.linkCode}/verify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "198.51.100.13",
      },
      body: JSON.stringify({ password: "wrong-password" }),
    });

    const limitedResponse = await POST(limitedRequest, {
      params: Promise.resolve({ code: link.linkCode }),
    });
    const limitedPayload = await limitedResponse.json();

    expect(limitedResponse.status).toBe(429);
    expect(limitedPayload.error).toBe("Too many attempts. Please try again later.");
    expect(Number(limitedResponse.headers.get("Retry-After") ?? "0")).toBeGreaterThan(0);
  });
});

describe("share verification admission", () => {
  beforeEach(() => {
    clearShareStore();
    vi.resetModules();
    vi.stubEnv("UPSTASH_REDIS_REST_URL", undefined);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function request(code: string, ip: string, password = "wrong", cookie = "") {
    return new NextRequest(`http://localhost/api/share/${code}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": ip, cookie },
      body: JSON.stringify({ password }),
    });
  }

  it("keeps a protected link limited when the client cycles unrelated codes and cookies", async () => {
    vi.useFakeTimers();
    const { POST: verify } = await import("./route");
    const { createShareLink: create, getShareLinkByCode } = await import("@/lib/share-links/share-link-store");
    const link = await create({ contentType: "prompt", contentId: "idea-wizard", password: "correct" });
    const ip = "203.0.113.70";
    const params = Promise.resolve({ code: link.linkCode });

    for (let i = 0; i < 5; i++) {
      expect((await verify(request(link.linkCode, ip), { params })).status).toBe(401);
    }
    for (let i = 0; i < 100; i++) {
      const code = `unrelated-${i}`;
      const response = await verify(request(code, ip, "wrong", `jfp_uid=changed-${i}`), {
        params: Promise.resolve({ code }),
      });
      expect(response.status).toBe(i < 15 ? 404 : 429);
    }

    const blocked = await verify(request(link.linkCode, ip, "correct"), { params });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBe(900);
    expect((await getShareLinkByCode(link.linkCode))?.viewCount).toBe(0);

    expect((await verify(request(link.linkCode, "203.0.113.71", "correct"), { params })).status).toBe(200);
    vi.advanceTimersByTime(15 * 60_000);
    expect((await verify(request(link.linkCode, ip, "correct"), { params })).status).toBe(200);
  });

  it("counts missing codes against the same client allowance", async () => {
    const { POST: verify } = await import("./route");
    for (let i = 0; i < 20; i++) {
      expect((await verify(request("empty", "203.0.113.72"), {
        params: Promise.resolve({ code: " " }),
      })).status).toBe(400);
    }
    const blocked = await verify(request("fresh-code", "203.0.113.72"), {
      params: Promise.resolve({ code: "fresh-code" }),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Cache-Control")).toContain("no-store");
  });

  function configureRedis() {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://quota.example.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
  }

  it("stops before per-link allocation or content reads when shared IP admission is unavailable", async () => {
    configureRedis();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const { POST: verify } = await import("./route");
    const response = await verify(request("protected", "203.0.113.73"), {
      params: Promise.resolve({ code: "protected" }),
    });
    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))[0]).toBe("EVAL");
  });

  it("stops before content reads when the shared per-link check is unavailable", async () => {
    configureRedis();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: [1, 900_000] })))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const { POST: verify } = await import("./route");
    const response = await verify(request("protected", "203.0.113.74"), {
      params: Promise.resolve({ code: "protected" }),
    });
    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const commands = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(commands[0][0]).toBe("EVAL");
    expect(commands[1][0]).toBe("EVAL");
    expect(commands[0][3]).not.toBe(commands[1][3]);
  });

  it("does not allocate a per-link quota when the shared IP quota is exhausted", async () => {
    configureRedis();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ result: [21, 900_000] }))
    );
    vi.stubGlobal("fetch", fetchMock);
    const { POST: verify } = await import("./route");
    const response = await verify(request("protected", "203.0.113.75"), {
      params: Promise.resolve({ code: "protected" }),
    });
    expect(response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

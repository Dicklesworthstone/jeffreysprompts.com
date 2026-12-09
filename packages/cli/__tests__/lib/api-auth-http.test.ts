import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClient } from "../../src/lib/api-client";
import {
  clearCredentials,
  getAccessToken,
  getCredentialsPath,
  getCurrentUser,
  loadCredentials,
  saveCredentials,
  type Credentials,
} from "../../src/lib/credentials";

const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function fixture(handler: (request: Request) => Response | Promise<Response>) {
  const directory = mkdtempSync(join(tmpdir(), "jfp-auth-http-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  servers.push(server);
  const env: NodeJS.ProcessEnv = {
    JFP_HOME: directory,
    JFP_PREMIUM_API_URL: "http://127.0.0.1:" + server.port + "/api",
  };
  const credentials: Credentials = {
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    email: "reader@example.com",
    tier: "premium",
    user_id: "reader-123",
  };
  await saveCredentials(credentials, env);
  return { env, credentials, client: new ApiClient({ env }) };
}

describe("API authentication over HTTP", () => {
  async function runAuth(env: NodeJS.ProcessEnv, ...args: string[]) {
    const child = Bun.spawn([process.execPath, new URL("../../../../jfp.ts", import.meta.url).pathname, ...args, "--json"], {
      env: { ...env, HOME: env.JFP_HOME }, stdout: "pipe", stderr: "pipe",
    });
    const [output, status] = await Promise.all([new Response(child.stdout).json(), child.exited]);
    return { output, status };
  }

  it("verifies an environment token against the server identity and distinguishes service failure from rejection", async () => {
    const observed: Array<[string, string | null]> = [];
    let response = json({ ok: true, data: { userId: "token-user", email: "live@example.com", tier: "free" } });
    const { env } = await fixture((request) => {
      observed.push([new URL(request.url).pathname, request.headers.get("authorization")]);
      return response;
    });
    env.JFP_TOKEN = "environment-access";
    const verified = await runAuth(env, "whoami", "--verify");
    expect(verified.status).toBe(0);
    expect(verified.output).toMatchObject({
      authenticated: true, verified: true, source: "environment", user_id: "token-user", email: "live@example.com", tier: "free",
    });
    for (const [body, status, code, authenticated] of [
      [{ error: "denied" }, 401, "session_rejected", false],
      [{ error: "busy" }, 503, "verification_unavailable", null],
      [{ ok: true, data: { email: "incomplete@example.com" } }, 200, "invalid_response", null],
    ] as const) {
      response = json(body, status);
      const failed = await runAuth(env, "whoami", "--verify");
      expect(failed).toMatchObject({ status: 1, output: { code, authenticated, verified: false } });
    }
    expect(observed).toEqual(Array(4).fill(["/api/cli/user", "Bearer environment-access"]));
  });

  it("revokes the signed-out refresh token after access expiry without clearing a concurrent new login", async () => {
    const requests: unknown[] = [];
    const { env, credentials } = await fixture(async (request) => {
      requests.push([request.method, new URL(request.url).pathname, request.headers.get("authorization"), await request.json()]);
      await saveCredentials({ ...credentials, user_id: "another-user", refresh_token: "another-refresh" }, env);
      return json({ success: true });
    });
    await saveCredentials({ ...credentials, expires_at: new Date(Date.now() - 60_000).toISOString() }, env);
    const logout = await runAuth(env, "logout", "--revoke");
    expect(logout).toMatchObject({ status: 0, output: { logged_out: true, revoked: true } });
    expect(requests).toEqual([["POST", "/api/cli/token/revoke", null, { token: "old-refresh", token_type_hint: "refresh_token" }]]);
    expect(await loadCredentials(env)).toMatchObject({ user_id: "another-user", refresh_token: "another-refresh" });
  });

  it("keeps local logout effective and fails explicit revocation on invalid receipts or access-only credentials", async () => {
    let calls = 0;
    const { env, credentials } = await fixture(() => {
      calls++;
      return json({ ok: true });
    });
    const unconfirmed = await runAuth(env, "logout", "--revoke");
    expect(unconfirmed).toMatchObject({ status: 1, output: { logged_out: true, revoked: false } });
    expect(unconfirmed.output.revoke_error).toContain("acknowledge");
    expect(await loadCredentials(env)).toBeNull();
    await saveCredentials({ ...credentials, refresh_token: undefined }, env);
    const accessOnly = await runAuth(env, "logout", "--revoke");
    expect(accessOnly).toMatchObject({ status: 1, output: { logged_out: true, revoked: false } });
    expect(accessOnly.output.revoke_error).toContain(credentials.expires_at);
    expect(await loadCredentials(env)).toBeNull();
    expect(calls).toBe(1);
  });

  it("uses a still-valid token without a refresh token in API calls and CLI identity reporting", async () => {
    const { client, env, credentials } = await fixture((request) => {
      return json({ authorization: request.headers.get("authorization") });
    });
    await saveCredentials({
      ...credentials, expires_at: new Date(Date.now() + 120_000).toISOString(), refresh_token: undefined,
    }, env);
    expect((await client.get("/cli/me")).data).toEqual({ authorization: "Bearer old-access" });
    for (const command of ["status", "whoami"]) {
      const child = Bun.spawn([process.execPath, new URL("../../../../jfp.ts", import.meta.url).pathname, command, "--json"], {
        env: { ...env, HOME: env.JFP_HOME }, stdout: "pipe", stderr: "pipe",
      });
      const output = await new Response(child.stdout).json();
      expect(await child.exited).toBe(0);
      expect(command === "status" ? output.auth : output).toMatchObject({
        authenticated: true, expired: false, email: credentials.email,
      });
    }
  });

  it("uses the original token during an early-refresh outage only while the same session is valid", async () => {
    let refreshStatus = 503;
    const { env, credentials } = await fixture(() => json({ error: "Cannot refresh" }, refreshStatus));
    const expiring = { ...credentials, expires_at: new Date(Date.now() + 120_000).toISOString() };
    await saveCredentials(expiring, env);
    expect(await getAccessToken(env)).toBe("old-access");
    refreshStatus = 401;
    expect(await getAccessToken(env)).toBeNull();
    refreshStatus = 503;
    await saveCredentials({ ...expiring, expires_at: new Date(Date.now() - 1).toISOString() }, env);
    expect(await getAccessToken(env)).toBeNull();
  });

  it("never restores a token after logout during a failed proactive refresh", async () => {
    const { env, credentials } = await fixture(async () => {
      await clearCredentials(env);
      return json({ error: "Unavailable" }, 503);
    });
    await saveCredentials({ ...credentials, expires_at: new Date(Date.now() + 120_000).toISOString() }, env);
    expect(await getAccessToken(env)).toBeNull();
    expect(await loadCredentials(env)).toBeNull();
  });

  it("refreshes a rejected unexpired token once and preserves request body and headers", async () => {
    const requests: { path: string; auth: string | null; body: string; custom: string | null }[] = [];
    const { client, env, credentials } = await fixture(async (request) => {
      const path = new URL(request.url).pathname;
      const body = await request.text();
      requests.push({
        path,
        auth: request.headers.get("authorization"),
        body,
        custom: request.headers.get("x-request-id"),
      });
      if (path.endsWith("/token/refresh")) {
        return json({
          ...credentials,
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
        });
      }
      if (request.headers.get("authorization") !== "Bearer rotated-access") {
        return json({ error: "Access token rejected" }, 401);
      }
      return json({ accepted: true });
    });

    const response = await client.post<{ accepted: boolean }>("/cli/items", { title: "Saved prompt" }, {
      headers: { "X-Request-Id": "request-123" },
    });

    expect(response).toMatchObject({ ok: true, status: 200, data: { accepted: true } });
    expect(requests.map((request) => request.path)).toEqual([
      "/api/cli/items",
      "/api/cli/token/refresh",
      "/api/cli/items",
    ]);
    expect(requests[0]).toMatchObject({
      auth: "Bearer old-access",
      custom: "request-123",
      body: JSON.stringify({ title: "Saved prompt" }),
    });
    expect(JSON.parse(requests[1].body)).toEqual({
      refresh_token: "old-refresh",
      client_id: "jfp-cli",
    });
    expect(requests[2]).toMatchObject({
      auth: "Bearer rotated-access",
      custom: "request-123",
      body: requests[0].body,
    });
    expect(await loadCredentials(env)).toMatchObject({
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
    });
  });

  it("shares one rotation across independent CLI processes", async () => {
    let rotations = 0;
    const observed: Array<string | null> = [];
    const { credentials, env } = await fixture(async request => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        rotations++;
        await Bun.sleep(200);
        return json({ ...credentials, access_token: "cross-process-access", refresh_token: "cross-process-refresh" });
      }
      observed.push(request.headers.get("authorization"));
      return json({ ok: true, data: { userId: credentials.user_id, email: credentials.email, tier: credentials.tier } });
    });
    await saveCredentials({ ...credentials, expires_at: "2000-01-01T00:00:00Z" }, env);
    const results = await Promise.all([runAuth(env, "whoami", "--verify"), runAuth(env, "whoami", "--verify")]);
    expect(results.map(result => result.status)).toEqual([0, 0]);
    expect(rotations).toBe(1);
    expect(observed).toEqual(["Bearer cross-process-access", "Bearer cross-process-access"]);
    expect((await loadCredentials(env))?.refresh_token).toBe("cross-process-refresh");
  });

  it("does not loop when the refreshed token is also rejected", async () => {
    let refreshes = 0;
    let attempts = 0;
    const { client, credentials } = await fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        refreshes++;
        return json({ ...credentials, access_token: "still-rejected" });
      }
      attempts++;
      return json({ error: "Not authorized" }, 401);
    });

    expect(await client.get("/cli/me")).toMatchObject({ ok: false, status: 401 });
    expect(attempts).toBe(2);
    expect(refreshes).toBe(1);
  });

  it("preserves stored credentials and the original 401 when refresh fails", async () => {
    let refreshes = 0;
    const { client, env } = await fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        refreshes++;
        return json({ error: "Unavailable" }, 503);
      }
      return json({ error: "Original rejection" }, 401);
    });
    const before = readFileSync(getCredentialsPath(env), "utf-8");

    expect(await client.get("/cli/me")).toMatchObject({
      ok: false,
      status: 401,
      error: "Original rejection",
    });
    expect(refreshes).toBe(1);
    expect(readFileSync(getCredentialsPath(env), "utf-8")).toBe(before);
  });

  it("never refreshes an explicit environment token or switches it to a stored account", async () => {
    const requests: { path: string; auth: string | null }[] = [];
    const { env } = await fixture((request) => {
      requests.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
      });
      return json({ error: "Rejected" }, 401);
    });
    env.JFP_TOKEN = "environment-access";
    const response = await new ApiClient({ env }).get("/cli/me");

    expect(response.status).toBe(401);
    expect(requests).toEqual([{ path: "/api/cli/me", auth: "Bearer environment-access" }]);
    expect((await loadCredentials(env))?.access_token).toBe("old-access");
  });

  it("does not refresh or retry a session without a refresh token", async () => {
    let requests = 0;
    const { env, client, credentials } = await fixture(() => {
      requests++;
      return json({ error: "Rejected" }, 401);
    });
    await saveCredentials({ ...credentials, refresh_token: undefined }, env);

    expect((await client.get("/cli/me")).status).toBe(401);
    expect(requests).toBe(1);
  });

  for (const invalid of ["another account", "expired token", "malformed credentials"] as const) {
    it("rejects refresh responses containing " + invalid + " without overwriting the session", async () => {
      let attempts = 0;
      const { client, env, credentials } = await fixture((request) => {
        if (new URL(request.url).pathname.endsWith("/token/refresh")) {
          if (invalid === "another account") {
            return json({ ...credentials, access_token: "foreign-access", user_id: "another-user" });
          }
          if (invalid === "expired token") {
            return json({
              ...credentials,
              access_token: "expired-access",
              expires_at: new Date(Date.now() - 60_000).toISOString(),
            });
          }
          return json({ access_token: "missing-other-fields" });
        }
        attempts++;
        return json({ error: "Rejected" }, 401);
      });
      const before = readFileSync(getCredentialsPath(env), "utf-8");

      expect((await client.get("/cli/me")).status).toBe(401);
      expect(attempts).toBe(1);
      expect(readFileSync(getCredentialsPath(env), "utf-8")).toBe(before);
    });
  }

  it("shares one rotating refresh token between concurrent rejected requests", async () => {
    const bothRejected = gate();
    let oldAttempts = 0;
    let refreshes = 0;
    const { client, credentials, env } = await fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        refreshes++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return json({
          ...credentials,
          access_token: "shared-access",
          refresh_token: "rotated-refresh",
        });
      }
      if (request.headers.get("authorization") === "Bearer shared-access") {
        return json({ accepted: true });
      }
      oldAttempts++;
      if (oldAttempts === 2) bothRejected.release();
      await bothRejected.promise;
      return json({ error: "Rejected" }, 401);
    });

    try {
      const results = await Promise.all([client.get("/cli/first"), client.get("/cli/second")]);
      expect(results.map((result) => result.ok)).toEqual([true, true]);
      expect(refreshes).toBe(1);
      expect((await loadCredentials(env))?.refresh_token).toBe("rotated-refresh");
    } finally {
      bothRejected.release();
    }
  });

  it("does not overwrite a new login that completes while refresh is pending", async () => {
    let attempts = 0;
    const { client, credentials, env } = await fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        await saveCredentials({
          ...credentials,
          access_token: "new-login-access",
          refresh_token: "new-login-refresh",
          user_id: "new-user",
        }, env);
        return json({ ...credentials, access_token: "stale-refresh-access" });
      }
      attempts++;
      return json({ error: "Rejected" }, 401);
    });

    expect((await client.get("/cli/me")).status).toBe(401);
    expect(attempts).toBe(1);
    expect(await loadCredentials(env)).toMatchObject({
      access_token: "new-login-access",
      refresh_token: "new-login-refresh",
      user_id: "new-user",
    });
  });

  it("makes no HTTP request when the caller signal is already aborted", async () => {
    let requests = 0;
    const { client } = await fixture(() => {
      requests++;
      return json({ accepted: true });
    });
    const controller = new AbortController();
    controller.abort();

    expect(await client.get("/cli/me", { signal: controller.signal })).toMatchObject({
      ok: false,
      status: 0,
      error: "Request cancelled",
    });
    expect(requests).toBe(0);
  });

  it("includes refresh waiting in the request deadline", async () => {
    const refreshing = gate();
    const finishRefresh = gate();
    const { env, credentials } = await fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        refreshing.release();
        await finishRefresh.promise;
        return json({ ...credentials, access_token: "late-access" });
      }
      return json({ error: "Rejected" }, 401);
    });
    const client = new ApiClient({ env, timeout: 250 });

    try {
      const result = client.get("/cli/me");
      await refreshing.promise;
      expect(await result).toMatchObject({ ok: false, status: 0, error: "Request timed out" });
      expect((await loadCredentials(env))?.access_token).toBe("old-access");
    } finally {
      finishRefresh.release();
    }
  });

  it("reuses a token rotated by another request when the original 401 arrives late", async () => {
    const lateRequest = gate();
    const sendLateResponse = gate();
    let refreshes = 0;
    const { client, credentials } = await fixture(async (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/token/refresh")) {
        refreshes++;
        await lateRequest.promise;
        return json({
          ...credentials,
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
        });
      }
      if (request.headers.get("authorization") === "Bearer rotated-access") {
        return json({ accepted: true });
      }
      if (path.endsWith("/late")) {
        lateRequest.release();
        await sendLateResponse.promise;
      }
      return json({ error: "Rejected" }, 401);
    });

    try {
      const first = client.get("/cli/first");
      const late = client.get("/cli/late");
      expect((await first).ok).toBe(true);
      sendLateResponse.release();
      expect((await late).ok).toBe(true);
      expect(refreshes).toBe(1);
    } finally {
      lateRequest.release();
      sendLateResponse.release();
    }
  });

  it("does not replay a delayed 401 under a different account", async () => {
    const requested = gate();
    const respond = gate();
    const authorizations: (string | null)[] = [];
    const { client, credentials, env } = await fixture(async (request) => {
      authorizations.push(request.headers.get("authorization"));
      requested.release();
      await respond.promise;
      return json({ error: "Rejected" }, 401);
    });

    try {
      const result = client.get("/cli/me");
      await requested.promise;
      await saveCredentials({
        ...credentials,
        access_token: "other-account-access",
        user_id: "other-user",
      }, env);
      respond.release();
      expect((await result).status).toBe(401);
      expect(authorizations).toEqual(["Bearer old-access"]);
      expect((await loadCredentials(env))?.user_id).toBe("other-user");
    } finally {
      respond.release();
    }
  });

  it("keeps a joining caller's own deadline while another caller refreshes", async () => {
    const refreshing = gate();
    const finishRefresh = gate();
    let refreshes = 0;
    const { client, credentials, env } = await fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        refreshes++;
        refreshing.release();
        await finishRefresh.promise;
        return json({ ...credentials, access_token: "shared-access" });
      }
      if (request.headers.get("authorization") === "Bearer shared-access") {
        return json({ accepted: true });
      }
      return json({ error: "Rejected" }, 401);
    });

    try {
      const first = client.get("/cli/first");
      await refreshing.promise;
      const impatient = new ApiClient({ env, timeout: 250 });
      expect(await impatient.get("/cli/impatient")).toMatchObject({
        ok: false,
        status: 0,
        error: "Request timed out",
      });
      finishRefresh.release();
      expect((await first).ok).toBe(true);
      expect(refreshes).toBe(1);
    } finally {
      finishRefresh.release();
    }
  });

  it("does not cancel another refresh waiter when the initiating caller cancels", async () => {
    const refreshing = gate();
    const waiterRequested = gate();
    const finishRefresh = gate();
    let refreshes = 0;
    const { client, credentials, env } = await fixture(async (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/token/refresh")) {
        refreshes++;
        refreshing.release();
        await finishRefresh.promise;
        return json({
          ...credentials,
          access_token: "shared-access",
          refresh_token: "rotated-refresh",
        });
      }
      if (request.headers.get("authorization") === "Bearer shared-access") {
        return json({ accepted: true });
      }
      if (path.endsWith("/waiter")) waiterRequested.release();
      return json({ error: "Rejected" }, 401);
    });

    try {
      const controller = new AbortController();
      const first = client.get("/cli/first", { signal: controller.signal });
      await refreshing.promise;
      const waiter = client.get("/cli/waiter");
      await waiterRequested.promise;
      controller.abort();
      expect(await first).toMatchObject({
        ok: false,
        status: 0,
        error: "Request cancelled",
      });
      finishRefresh.release();
      expect((await waiter).ok).toBe(true);
      expect(refreshes).toBe(1);
      expect((await loadCredentials(env))?.refresh_token).toBe("rotated-refresh");
    } finally {
      finishRefresh.release();
    }
  });

  it("does not restore a session logged out while refresh is pending", async () => {
    const refreshing = gate();
    const finishRefresh = gate();
    const { client, credentials, env } = await fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        refreshing.release();
        await finishRefresh.promise;
        return json({ ...credentials, access_token: "late-access" });
      }
      return json({ error: "Rejected" }, 401);
    });

    try {
      const result = client.get("/cli/me");
      await refreshing.promise;
      await clearCredentials(env);
      finishRefresh.release();
      expect((await result).status).toBe(401);
      expect(await loadCredentials(env)).toBeNull();
    } finally {
      finishRefresh.release();
    }
  });

  it("orders overlapping login and logout writes in the same process", async () => {
    const { env, credentials } = await fixture(() => json({ accepted: true }));
    // This exercises process-local ordering; it does not claim a cross-process lock.
    const saving = saveCredentials({ ...credentials, access_token: "new-login" }, env);
    const clearing = clearCredentials(env);

    await Promise.all([saving, clearing]);

    expect(await loadCredentials(env)).toBeNull();
  });

  it("accepts a newly refreshed token with less than five minutes remaining", async () => {
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const { client, credentials, env } = await fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/token/refresh")) {
        return json({
          ...credentials,
          access_token: "short-lived-access",
          expires_at: expiresAt,
        });
      }
      if (request.headers.get("authorization") === "Bearer short-lived-access") {
        return json({ accepted: true });
      }
      return json({ error: "Rejected" }, 401);
    });

    expect((await client.get("/cli/me")).ok).toBe(true);
    expect((await loadCredentials(env))?.expires_at).toBe(expiresAt);
  });

  it("reports the current user after a refresh issues a short-lived token", async () => {
    let refreshes = 0;
    const { credentials, env } = await fixture((request) => {
      if (!new URL(request.url).pathname.endsWith("/token/refresh")) {
        return json({ error: "Unexpected request" }, 404);
      }
      refreshes++;
      return json({
        ...credentials,
        access_token: "short-lived-access",
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      });
    });
    await saveCredentials({
      ...credentials,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    }, env);

    expect(await getCurrentUser(env)).toEqual({
      email: credentials.email,
      tier: credentials.tier,
      userId: credentials.user_id,
    });
    expect(refreshes).toBe(1);
    expect((await loadCredentials(env))?.access_token).toBe("short-lived-access");
  });

  for (const reason of ["cancelled", "timed out"] as const) {
    it("preserves a request's " + reason + " result while consuming a JSON body", async () => {
      const streaming = gate();
      const finishBody = gate();
      const { env } = await fixture(() => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"pending":' + " ".repeat(8192)));
            streaming.release();
            void finishBody.promise.then(() => {
              try {
                controller.enqueue(new TextEncoder().encode("true}"));
                controller.close();
              } catch {
                // The peer may have cancelled the stream.
              }
            });
          },
        });
        return new Response(body, { headers: { "Content-Type": "application/json" } });
      });
      const controller = new AbortController();
      const client = new ApiClient({ env, timeout: reason === "timed out" ? 250 : 5_000 });

      try {
        const result = client.get("/cli/slow-body", { signal: controller.signal });
        await streaming.promise;
        // Let headers and the first JSON chunk reach the client before cancellation.
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (reason === "cancelled") controller.abort();
        expect(await result).toMatchObject({
          ok: false,
          status: 0,
          error: "Request " + reason,
        });
      } finally {
        finishBody.release();
      }
    });
  }
});

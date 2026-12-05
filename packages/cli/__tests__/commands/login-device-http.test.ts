import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PROJECT_ROOT = resolve(import.meta.dir, "../../../..");
const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deviceCode(overrides: Record<string, unknown> = {}) {
  return {
    device_code: "test-device-code",
    user_code: "TEST1234",
    verification_url: "https://verify.example.com/cli",
    expires_in: 60,
    interval: 1,
    ...overrides,
  };
}

function credentials() {
  return {
    access_token: "test-access-token",
    refresh_token: "test-refresh-token",
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    email: "reader@example.com",
    tier: "premium",
    user_id: "reader-123",
  };
}

function unfinishedJson(status = 200): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Flush headers and a partial JSON document; the client must retain its
      // deadline while reading the rest, not only until fetch() resolves.
      controller.enqueue(new TextEncoder().encode('{"pending":' + " ".repeat(8192)));
    },
  }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fixture(handler: (request: Request) => Response | Promise<Response>) {
  const directory = mkdtempSync(join(tmpdir(), "jfp-login-device-http-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    JFP_HOME: directory,
    JFP_PREMIUM_URL: "http://127.0.0.1:" + server.port,
    NO_COLOR: "1",
  };
  delete env.XDG_CONFIG_HOME;
  delete env.JFP_PREMIUM_API_URL;
  delete env.JFP_TOKEN;
  return {
    env,
    credentialsPath: join(directory, ".config", "jfp", "credentials.json"),
  };
}

async function runLogin(env: NodeJS.ProcessEnv, timeout: number | string) {
  const started = performance.now();
  const child = Bun.spawn({
    cmd: [
      process.execPath, "run", join(PROJECT_ROOT, "jfp.ts"),
      "login", "--remote", "--json", "--timeout=" + timeout,
    ],
    cwd: PROJECT_ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const numericTimeout = Number(timeout);
  const budget = Number.isFinite(numericTimeout) && numericTimeout > 0 && numericTimeout < 60_000
    ? numericTimeout
    : 1000;
  let watchdogExpired = false;
  const watchdog = setTimeout(() => {
    watchdogExpired = true;
    child.kill();
  }, budget + 5000);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(watchdogExpired).toBe(false);
    const events = stdout.trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    if (events.length === 0) throw new Error("Login produced no JSON output: " + stderr);
    return { events, stderr, exitCode, elapsed: performance.now() - started };
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill();
  }
}

describe("device login deadlines over HTTP", () => {
  it("does not start a second login when an environment token is active", async () => {
    let requests = 0;
    const { env, credentialsPath } = fixture(() => {
      requests++;
      return json({}, 500);
    });
    env.JFP_TOKEN = "test-environment-token";
    const result = await runLogin(env, 1000);
    expect(result.exitCode).toBe(0);
    expect(result.events).toMatchObject([{ code: "already_logged_in", source: "environment" }]);
    expect(requests).toBe(0);
    expect(existsSync(credentialsPath)).toBe(false);
  });

  for (const phase of ["headers", "body"] as const) {
    it("bounds a stalled device-code response " + phase, async () => {
      let requests = 0;
      const { env, credentialsPath } = fixture(() => {
        requests++;
        return phase === "body"
          ? unfinishedJson()
          : new Promise<Response>(() => {});
      });

      const result = await runLogin(env, 250);

      expect(result.exitCode).toBe(1);
      expect(result.events.at(-1)).toMatchObject({ error: true, code: "timeout" });
      expect(requests).toBe(1);
      expect(existsSync(credentialsPath)).toBe(false);
    }, 8000);
  }

  it("does not poll after a server interval longer than the requested timeout", async () => {
    let polls = 0;
    const { env, credentialsPath } = fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) {
        return json(deviceCode({ interval: 3600 }));
      }
      polls++;
      return json(credentials());
    });

    const result = await runLogin(env, 250);

    expect(result.exitCode).toBe(1);
    expect(result.events.at(-1)).toMatchObject({ code: "timeout" });
    expect(polls).toBe(0);
    expect(existsSync(credentialsPath)).toBe(false);
  }, 8000);

  it("stops at device-code expiry even when the user allows more time", async () => {
    let polls = 0;
    const { env, credentialsPath } = fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) {
        return json(deviceCode({ expires_in: 1, interval: 2 }));
      }
      polls++;
      return json(credentials());
    });

    const result = await runLogin(env, 5000);

    expect(result.exitCode).toBe(1);
    expect(result.events.at(-1)).toMatchObject({ code: "expired_token" });
    expect(polls).toBe(0);
    expect(result.elapsed).toBeLessThan(4500);
    expect(existsSync(credentialsPath)).toBe(false);
  }, 12000);

  it("counts the initial response latency against the device code lifetime", async () => {
    let polls = 0;
    const { env, credentialsPath } = fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) {
        await Bun.sleep(1100);
        return json(deviceCode({ expires_in: 1 }));
      }
      polls++;
      return json(credentials());
    });

    const result = await runLogin(env, 5000);

    expect(result.exitCode).toBe(1);
    expect(result.events).toEqual([
      expect.objectContaining({ error: true, code: "expired_token" }),
    ]);
    expect(polls).toBe(0);
    expect(existsSync(credentialsPath)).toBe(false);
  }, 12000);

  for (const phase of ["headers", "success body", "error body"] as const) {
    it("bounds a stalled token response " + phase + " without saving credentials", async () => {
      let polls = 0;
      const { env, credentialsPath } = fixture((request) => {
        if (new URL(request.url).pathname.endsWith("/device-code")) return json(deviceCode());
        polls++;
        if (phase === "headers") return new Promise<Response>(() => {});
        return unfinishedJson(phase === "error body" ? 400 : 200);
      });

      const result = await runLogin(env, 1500);

      expect(result.exitCode).toBe(1);
      expect(result.events.at(-1)).toMatchObject({ code: "timeout" });
      expect(polls).toBe(1);
      expect(existsSync(credentialsPath)).toBe(false);
    }, 10000);
  }

  it("does not accept credentials returned after the total deadline", async () => {
    let polls = 0;
    let releaseToken!: () => void;
    let tokenReturned!: () => void;
    const releaseResponse = new Promise<void>((resolve) => { releaseToken = resolve; });
    const returned = new Promise<void>((resolve) => { tokenReturned = resolve; });
    const { env, credentialsPath } = fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) return json(deviceCode());
      polls++;
      await releaseResponse;
      tokenReturned();
      return json(credentials());
    });

    try {
      const result = await runLogin(env, 5000);

      expect(result.exitCode).toBe(1);
      expect(result.events.at(-1)).toMatchObject({ code: "timeout" });
      expect(polls).toBe(1);
      releaseToken();
      await returned;
      expect(existsSync(credentialsPath)).toBe(false);
    } finally {
      releaseToken();
    }
  }, 12000);

  it("keeps slow_down's increased interval after later authorization_pending responses", async () => {
    const polls: number[] = [];
    const bodies: unknown[] = [];
    const { env, credentialsPath } = fixture(async (request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) return json(deviceCode());
      polls.push(performance.now());
      bodies.push(await request.json());
      if (polls.length === 1) return json({ error: "slow_down" }, 400);
      if (polls.length === 2) return json({ error: "authorization_pending" }, 400);
      return json(credentials());
    });

    const result = await runLogin(env, 22_000);

    expect(result.exitCode).toBe(0);
    expect(result.events.at(-1)).toMatchObject({ authenticated: true, email: "reader@example.com" });
    expect(polls).toHaveLength(3);
    expect(polls[1]! - polls[0]!).toBeGreaterThanOrEqual(5900);
    expect(polls[2]! - polls[1]!).toBeGreaterThanOrEqual(5900);
    expect(bodies).toEqual(Array.from({ length: 3 }, () => ({
      device_code: "test-device-code",
      client_id: "jfp-cli",
    })));
    expect(JSON.parse(readFileSync(credentialsPath, "utf8"))).toMatchObject({
      access_token: "test-access-token",
      refresh_token: "test-refresh-token",
      user_id: "reader-123",
    });
  }, 30000);

  it("uses the five-second default when the server omits its interval", async () => {
    let polls = 0;
    const { env, credentialsPath } = fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) {
        return json(deviceCode({ interval: undefined }));
      }
      polls++;
      return json(credentials());
    });

    const result = await runLogin(env, 2500);

    expect(result.exitCode).toBe(1);
    expect(result.events.at(-1)).toMatchObject({ code: "timeout" });
    expect(polls).toBe(0);
    expect(existsSync(credentialsPath)).toBe(false);
  }, 10000);

  for (const malformed of [
    null,
    deviceCode({ expires_in: "60" }),
    deviceCode({ expires_in: -1 }),
    deviceCode({ interval: 0 }),
    deviceCode({ interval: "soon" }),
  ]) {
    it("rejects malformed device-code timing data: " + JSON.stringify(malformed), async () => {
      const { env, credentialsPath } = fixture(() => json(malformed));
      const result = await runLogin(env, 1000);

      expect(result.exitCode).toBe(1);
      expect(result.events.at(-1)).toMatchObject({ code: "device_code_failed" });
      expect(existsSync(credentialsPath)).toBe(false);
    }, 8000);
  }

  for (const timeout of ["0", "-1", "not-a-number", "2147483648"]) {
    it("rejects invalid timeout " + timeout + " before contacting the server", async () => {
      let requests = 0;
      const { env, credentialsPath } = fixture(() => {
        requests++;
        return json(deviceCode());
      });
      const result = await runLogin(env, timeout);

      expect(result.exitCode).toBe(2);
      expect(result.events.at(-1)).toMatchObject({ code: "invalid_timeout" });
      expect(requests).toBe(0);
      expect(existsSync(credentialsPath)).toBe(false);
    }, 8000);
  }

  it("does not save expired credentials from an otherwise successful token response", async () => {
    const { env, credentialsPath } = fixture((request) => {
      if (new URL(request.url).pathname.endsWith("/device-code")) return json(deviceCode());
      return json({ ...credentials(), expires_at: "2000-01-01T00:00:00.000Z" });
    });

    const result = await runLogin(env, 5000);

    expect(result.exitCode).toBe(1);
    expect(result.events.at(-1)).toMatchObject({ code: "invalid_response" });
    expect(existsSync(credentialsPath)).toBe(false);
  }, 12000);
});

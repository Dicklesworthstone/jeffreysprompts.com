/**
 * Login Command
 *
 * Authenticates users via browser-based OAuth flow for local machines.
 * Uses a local HTTP server to receive the callback token.
 * Falls back to device code flow for headless/SSH environments (separate task).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { randomBytes } from "crypto";
import { URL } from "url";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import open from "open";
import chalk from "chalk";
import boxen from "boxen";
import {
  CredentialsSchema,
  saveCredentials,
  loadCredentials,
  isExpired,
  type Credentials,
} from "../lib/credentials";
import { shouldOutputJson } from "../lib/utils";

const DEFAULT_TIMEOUT = 120_000; // 2 minutes
const MAX_TIMEOUT = 2_147_483_647; // Largest delay supported by JS timers

// 16 random bytes hex-encoded -> the 32-hex state nonce the premium backend
// echoes back to the loopback callback so we can reject spoofed callbacks.
const CALLBACK_STATE_BYTES = 16;

export interface LoginOptions {
  remote?: boolean;
  timeout?: number;
  json?: boolean;
}

function getPremiumUrl(): string {
  return process.env.JFP_PREMIUM_URL ?? "https://pro.jeffreysprompts.com";
}

/**
 * Main login command handler
 */
export async function loginCommand(options: LoginOptions = {}): Promise<void> {
  const jsonOutput = shouldOutputJson(options);
  // CAC may pass --timeout as a string. Validate before creating any timer or
  // request, rather than letting NaN/negative/overflow values change its meaning.
  const timeout = Number(options.timeout ?? DEFAULT_TIMEOUT);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT) {
    const message = "Timeout must be a positive integer no greater than " + MAX_TIMEOUT + " milliseconds";
    if (jsonOutput) writeJsonError("invalid_timeout", message);
    else console.log(chalk.red(message));
    process.exit(2);
  }
  options = { ...options, timeout };

  if (process.env.JFP_TOKEN) {
    const message = "Already authenticated via JFP_TOKEN. Unset JFP_TOKEN to sign in to another account.";
    if (jsonOutput) writeJsonError("already_logged_in", message, { source: "environment" });
    else console.log(chalk.yellow(message));
    return;
  }

  // Check if already logged in
  const existing = await loadCredentials();
  if (existing && !isExpired(existing)) {
    if (jsonOutput) {
      writeJsonError("already_logged_in", `Already logged in as ${existing.email}`, {
        email: existing.email,
      });
    } else {
      console.log(chalk.yellow("You are already logged in as " + existing.email));
      console.log(chalk.dim("Run 'jfp logout' first to switch accounts"));
    }
    return;
  }

  // Force remote flow if requested or if no display available
  if (options.remote || !canOpenBrowser()) {
    return loginRemote(options);
  }

  return loginLocal(options);
}

/**
 * Check if we can open a browser on this system
 */
function canOpenBrowser(): boolean {
  // Check if we're in an SSH session
  if (process.env.SSH_CLIENT || process.env.SSH_TTY) {
    return false;
  }

  // Check for display on Linux
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return false;
  }

  return true;
}

/**
 * Local browser-based login flow
 */
async function loginLocal(options: LoginOptions): Promise<void> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const jsonOutput = shouldOutputJson(options);

  if (!jsonOutput) {
    console.log(chalk.dim("Starting login flow..."));
  }

  const callbackState = createLocalCallbackState();

  // Start local server to receive callback
  const { port, tokenPromise, close } = await startCallbackServer(timeout, callbackState);

  // Build auth URL
  const authUrl = new URL(`${getPremiumUrl()}/cli/auth`);
  authUrl.searchParams.set("port", String(port));
  authUrl.searchParams.set("redirect", "local");
  authUrl.searchParams.set("state", callbackState);

  if (!jsonOutput) {
    console.log(chalk.dim("\nOpening browser to sign in with Google..."));
    console.log(chalk.dim(`URL: ${authUrl.toString()}\n`));
  }

  // Open browser
  try {
    await open(authUrl.toString());
  } catch {
    if (!jsonOutput) {
      console.log(chalk.yellow("Could not open browser automatically."));
      console.log(`Please visit: ${chalk.cyan(authUrl.toString())}`);
    }
  }

  if (!jsonOutput) {
    console.log(chalk.dim("Waiting for authentication..."));
  }

  try {
    const credentials = await tokenPromise;
    close();

    // Save credentials
    await saveCredentials(credentials);

    if (jsonOutput) {
      writeJson({
        authenticated: true,
        email: credentials.email,
        tier: credentials.tier,
      });
    } else {
      console.log(
        boxen(
          `${chalk.green("✓")} Logged in as ${chalk.bold(credentials.email)}\n` +
            `Tier: ${chalk.cyan(credentials.tier)}`,
          { padding: 1, margin: 1, borderStyle: "round", borderColor: "green" }
        )
      );
    }
  } catch (err) {
    close();

    if (err instanceof Error && err.message === "timeout") {
      if (jsonOutput) {
        writeJsonError("timeout", "Login timed out");
      } else {
        console.log(chalk.red("\nLogin timed out. Please try again."));
        console.log(chalk.dim("Tip: Use 'jfp login --remote' for headless environments"));
      }
    } else {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (jsonOutput) {
        writeJsonError("login_failed", errorMessage);
      } else {
        console.log(chalk.red("\nLogin failed:"), errorMessage);
      }
    }
    process.exit(1);
  }
}

function createLocalCallbackState(): string {
  return randomBytes(CALLBACK_STATE_BYTES).toString("hex");
}

interface CallbackServer {
  port: number;
  tokenPromise: Promise<Credentials>;
  close: () => void;
}

/**
 * Start a local HTTP server to receive the OAuth callback.
 * Exported for tests; production use stays inside loginLocal().
 */
export async function startCallbackServer(
  timeoutMs: number,
  expectedState: string
): Promise<CallbackServer> {
  return new Promise((resolve, reject) => {
    let resolveToken!: (creds: Credentials) => void;
    let rejectToken!: (err: Error) => void;
    let callbackServerReady = false;

    const tokenPromise = new Promise<Credentials>((res, rej) => {
      resolveToken = res;
      rejectToken = rej;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url!, `http://localhost`);

      if (url.pathname === "/callback") {
        // Parse token from query params
        const token = url.searchParams.get("token");
        const email = url.searchParams.get("email");
        const rawTier = url.searchParams.get("tier");
        // Validate tier is a known value, default to "free" if unrecognized
        const tier: "free" | "premium" = rawTier === "premium" ? "premium" : "free";
        const expiresAt = url.searchParams.get("expires_at");
        const userId = url.searchParams.get("user_id");
        const refreshToken = url.searchParams.get("refresh_token");
        const state = url.searchParams.get("state");
        const error = url.searchParams.get("error");
        const errorDescription = url.searchParams.get("error_description");

        // A callback that doesn't echo our nonce is not the login we started.
        // Reject the request but keep the server alive for the real callback.
        if (state !== expectedState) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end(errorPage("Invalid callback state"));
          return;
        }

        if (error) {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(errorPage(errorDescription ?? error));
          rejectToken(new Error(errorDescription ?? error));
          return;
        }

        const credentials = parseLoginCredentials({
          access_token: token,
          refresh_token: refreshToken ?? undefined,
          expires_at: expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          email,
          tier,
          user_id: userId,
        });
        if (!credentials) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end(errorPage("Invalid callback parameters"));
          rejectToken(new Error("Invalid callback parameters"));
          return;
        }

        // Success!
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(successPage(credentials.email));

        resolveToken(credentials);
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });

    const closeServer = () => {
      try {
        server.close();
      } catch {
        // Ignore close errors for already-closed servers.
      }
    };

    // Configure server timeouts to prevent hung connections
    // Keep-alive timeout: close idle connections after 5 seconds
    server.keepAliveTimeout = 5000;
    // Headers timeout: reject slow clients after 10 seconds
    server.headersTimeout = 10000;
    // Request timeout: 30 seconds max per request
    server.requestTimeout = 30000;

    // Find available port by listening on port 0
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      if (port === 0) {
        const error = new Error("Failed to bind to a port");
        closeServer();
        reject(error);
        rejectToken(error);
        return;
      }

      // Set timeout
      const timeoutId = setTimeout(() => {
        rejectToken(new Error("timeout"));
      }, timeoutMs);

      callbackServerReady = true;
      resolve({
        port,
        tokenPromise: tokenPromise.finally(() => clearTimeout(timeoutId)),
        close: closeServer,
      });
    });

    server.on("error", (err) => {
      closeServer();
      if (!callbackServerReady) {
        reject(err);
      }
      rejectToken(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

/**
 * HTML page shown after successful login
 */
function successPage(email: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <title>Login Successful</title>
  <style>
    body { font-family: system-ui; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #0a0a0a; color: #fff; }
    .card { text-align: center; padding: 2rem; }
    .check { font-size: 4rem; color: #22c55e; }
    h1 { margin: 1rem 0 0.5rem; }
    p { color: #888; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✓</div>
    <h1>Login Successful!</h1>
    <p>Signed in as ${escapeHtml(email)}</p>
    <p>You can close this window and return to the terminal.</p>
  </div>
</body>
</html>`;
}

/**
 * HTML page shown after failed login
 */
function errorPage(error: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <title>Login Failed</title>
  <style>
    body { font-family: system-ui; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #0a0a0a; color: #fff; }
    .card { text-align: center; padding: 2rem; }
    .x { font-size: 4rem; color: #ef4444; }
    h1 { margin: 1rem 0 0.5rem; }
    p { color: #888; }
  </style>
</head>
<body>
  <div class="card">
    <div class="x">✕</div>
    <h1>Login Failed</h1>
    <p>${escapeHtml(error)}</p>
    <p>Please close this window and try again.</p>
  </div>
</body>
</html>`;
}

/**
 * Escape HTML special characters to prevent XSS
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// RFC 8628 defaults to five seconds when the server omits its interval.
const DEFAULT_POLL_INTERVAL = 5_000;

function parseLoginCredentials(payload: unknown): Credentials | null {
  const parsed = CredentialsSchema.safeParse(payload);
  return parsed.success && !isExpired(parsed.data) ? parsed.data : null;
}

const DeviceCodeResponseSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_url: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().optional(),
});

const DeviceTokenErrorSchema = z.object({
  error: z.string().min(1),
  error_description: z.string().optional(),
});

class DeviceLoginError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DeviceLoginError";
  }
}

/**
 * One monotonic deadline covers device-code initiation, response bodies, waits,
 * and token polling. Tightening it to the device code's lifetime never extends
 * the user's timeout or restarts the clock after a slow request.
 */
function createDeviceLoginDeadline(timeoutMs: number) {
  const startedAt = performance.now();
  let expiresAt = startedAt + timeoutMs;
  let failure = new DeviceLoginError("timeout", "Authentication timed out. Please try again.");
  let completed = false;
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(failure), timeoutMs);

  const assertActive = () => {
    if (completed) return;
    if (performance.now() >= expiresAt) controller.abort(failure);
    if (controller.signal.aborted) throw failure;
  };

  return {
    signal: controller.signal,
    assertActive,
    limitToDeviceExpiry(seconds: number) {
      // The code is issued during the initial request. Count from its start
      // conservatively so response latency cannot prolong the code's lifetime.
      const deviceExpiresAt = startedAt + seconds * 1000;
      if (deviceExpiresAt <= expiresAt) {
        expiresAt = deviceExpiresAt;
        failure = new DeviceLoginError("expired_token", "Device code expired. Please try again.");
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(failure), Math.max(0, expiresAt - performance.now()));
      }
      assertActive();
    },
    async wait(milliseconds: number) {
      assertActive();
      // Clamp and round up: oversized intervals cannot overflow a timer, and a
      // wait ending at the deadline must never turn into one final token poll.
      const remaining = expiresAt - performance.now();
      await delay(Math.ceil(Math.min(milliseconds, remaining)), undefined, {
        signal: controller.signal,
      });
      assertActive();
    },
    complete() {
      // Once a timely token is fully validated, authentication has succeeded.
      // Finish local persistence without reporting a timeout after a write.
      assertActive();
      completed = true;
      clearTimeout(timer);
    },
    close() {
      clearTimeout(timer);
    },
  };
}

async function readDeviceJson(
  response: Response,
  deadline: ReturnType<typeof createDeviceLoginDeadline>,
  code: string,
  message: string
): Promise<unknown> {
  try {
    const payload: unknown = await response.json();
    deadline.assertActive();
    return payload;
  } catch {
    // An aborted body is a timeout/expiry, not a malformed JSON response.
    deadline.assertActive();
    throw new DeviceLoginError(code, message);
  }
}

/**
 * Remote device code login flow.
 * Uses RFC 8628 OAuth 2.0 Device Authorization Grant.
 */
async function loginRemote(options: LoginOptions): Promise<void> {
  const deadline = createDeviceLoginDeadline(options.timeout ?? DEFAULT_TIMEOUT);
  const jsonOutput = shouldOutputJson(options);
  const premiumUrl = getPremiumUrl().replace(/\/$/, "");

  if (!jsonOutput) {
    console.log(chalk.dim("Initiating device code authentication...\n"));
  }

  try {
    let deviceCodeResponse: Response;
    try {
      deviceCodeResponse = await fetch(premiumUrl + "/api/cli/device-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: deadline.signal,
        body: JSON.stringify({ client_id: "jfp-cli" }),
      });
    } catch (error) {
      deadline.assertActive();
      const message = error instanceof Error ? error.message : String(error);
      throw new DeviceLoginError("network_error", "Could not reach authentication server: " + message);
    }

    deadline.assertActive();
    if (!deviceCodeResponse.ok) {
      throw new DeviceLoginError("device_code_failed", "Failed to initiate authentication");
    }

    const devicePayload = DeviceCodeResponseSchema.safeParse(await readDeviceJson(
      deviceCodeResponse, deadline, "device_code_failed", "Invalid device code response"
    ));
    if (!devicePayload.success) {
      throw new DeviceLoginError("device_code_failed", "Authentication server returned an invalid device code response");
    }

    const { device_code, user_code, verification_url, expires_in, interval } = devicePayload.data;
    deadline.limitToDeviceExpiry(expires_in);

    if (jsonOutput) {
      writeJson({
        status: "pending",
        authenticated: false,
        verification_url,
        user_code: formatUserCode(user_code),
        message: "Visit " + verification_url + " and enter code: " + formatUserCode(user_code),
      });
    } else {
      console.log(
        boxen(
          "To sign in, visit:\n\n" +
            "  " + chalk.cyan(verification_url) + "\n\n" +
            "And enter code:\n\n" +
            "  " + chalk.bold.yellow(formatUserCode(user_code)),
          {
            padding: 1,
            margin: 1,
            borderStyle: "round",
            title: "Device Authentication",
            titleAlignment: "center",
          }
        )
      );
      console.log(chalk.dim("\nWaiting for authentication..."));
      console.log(chalk.dim("(Press Ctrl+C to cancel)\n"));
    }

    let pollInterval = interval === undefined ? DEFAULT_POLL_INTERVAL : interval * 1000;

    while (true) {
      await deadline.wait(pollInterval);

      let tokenResponse: Response;
      try {
        tokenResponse = await fetch(premiumUrl + "/api/cli/device-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: deadline.signal,
          body: JSON.stringify({ device_code, client_id: "jfp-cli" }),
        });
      } catch {
        deadline.assertActive();
        // Reduce polling after transport failures; the total deadline still
        // bounds retries even when the server never becomes reachable.
        pollInterval *= 2;
        if (!jsonOutput) process.stdout.write("x");
        continue;
      }

      deadline.assertActive();
      if (tokenResponse.ok) {
        const tokenPayload = await readDeviceJson(
          tokenResponse, deadline, "invalid_response", "Authentication server returned invalid JSON"
        );
        const credentials = parseLoginCredentials(tokenPayload);
        if (!credentials) {
          throw new DeviceLoginError("invalid_response", "Authentication server returned expired or invalid credentials");
        }

        // A response arriving after the deadline cannot create a new session.
        deadline.complete();
        await saveCredentials(credentials);

        if (jsonOutput) {
          writeJson({
            authenticated: true,
            email: credentials.email,
            tier: credentials.tier,
          });
        } else {
          console.log(
            boxen(
              chalk.green("✓") + " Logged in as " + chalk.bold(credentials.email) + "\n" +
                "Tier: " + chalk.cyan(credentials.tier),
              { padding: 1, margin: 1, borderStyle: "round", borderColor: "green" }
            )
          );
        }
        return;
      }

      const errorPayload = await readDeviceJson(
        tokenResponse, deadline, "invalid_response",
        "Server returned non-JSON error (status " + tokenResponse.status + ")"
      );
      const parsedError = DeviceTokenErrorSchema.safeParse(errorPayload);
      if (!parsedError.success) {
        throw new DeviceLoginError("invalid_response", "Authentication server returned an invalid error response");
      }
      const errorBody = parsedError.data;

      if (errorBody.error === "authorization_pending") {
        if (!jsonOutput) process.stdout.write(".");
        continue;
      }
      if (errorBody.error === "slow_down") {
        // RFC 8628 requires this increase for every subsequent request.
        pollInterval += 5000;
        continue;
      }
      if (errorBody.error === "expired_token") {
        throw new DeviceLoginError("expired_token", "Device code expired. Please try again.");
      }
      if (errorBody.error === "access_denied") {
        throw new DeviceLoginError("access_denied", "Authentication was denied.");
      }
      throw new DeviceLoginError(
        errorBody.error, errorBody.error_description || errorBody.error
      );
    }
  } catch (error) {
    let failure = error;
    try {
      deadline.assertActive();
    } catch (deadlineError) {
      failure = deadlineError;
    }

    const code = failure instanceof DeviceLoginError ? failure.code : "login_failed";
    const message = failure instanceof Error ? failure.message : String(failure);
    if (jsonOutput) {
      writeJsonError(code, message);
    } else {
      console.log(chalk.red("\n\n" + message));
    }
    process.exit(1);
  } finally {
    deadline.close();
  }
}

function writeJson(payload: Record<string, unknown>): void {
  console.log(JSON.stringify(payload));
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  writeJson({ error: true, code, message, ...extra });
}

/**
 * Format user code for display (e.g., "XYZW1234" -> "XYZW-1234")
 */
function formatUserCode(code: string): string {
  // Format as "XXXX-XXXX" for easier reading
  if (code.length === 8 && !code.includes("-")) {
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }
  return code;
}

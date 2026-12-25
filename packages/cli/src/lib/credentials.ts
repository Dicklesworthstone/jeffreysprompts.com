/**
 * Credential Storage Module
 *
 * Securely stores and retrieves authentication tokens for the CLI.
 * - XDG Base Directory compliant storage location
 * - Atomic file operations (no partial writes)
 * - Token expiry checking with buffer
 * - Automatic token refresh when expired
 * - Environment variable override for CI/CD
 */

import { Database } from "bun:sqlite";
import { homedir } from "os";
import { join, dirname } from "path";
import { readFile, unlink, mkdir, chmod, rename } from "fs/promises";
import { randomUUID } from "node:crypto";
import { existsSync } from "fs";
import { z } from "zod";
import { atomicWriteFile } from "./utils";

// Premium API base URL (resolved per call to allow env overrides in tests)

/**
 * Zod schema for credentials validation
 * Ensures all required fields are present and have correct types
 */
export const CredentialsSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_at: z.string().min(1), // ISO 8601
  email: z.string().email(),
  tier: z.enum(["free", "premium"]),
  user_id: z.string().min(1),
});

export type Credentials = z.infer<typeof CredentialsSchema>;

/**
 * Get XDG Base Directory compliant credentials path
 * Re-reads HOME env var each time for testability
 */
export function getCredentialsPath(env = process.env): string {
  const xdgConfig = env.XDG_CONFIG_HOME;
  // Prefer JFP_HOME when provided to keep CLI state isolated (matches config.ts behavior).
  // Fall back to HOME or system homedir() for default resolution.
  const home = env.JFP_HOME || env.HOME || homedir();
  const configDir = xdgConfig || join(home, ".config");
  return join(configDir, "jfp", "credentials.json");
}

/**
 * Load credentials from disk
 * Returns null if not logged in or credentials are invalid
 * Uses Zod schema for complete runtime validation
 */
export async function loadCredentials(env = process.env): Promise<Credentials | null> {
  return readCredentialsFile(getCredentialsPath(env), env);
}

async function readCredentialsFile(path: string, env: NodeJS.ProcessEnv): Promise<Credentials | null> {
  if (!existsSync(path)) {
    return null;
  }

  try {
    const content = await readFile(path, "utf-8");
    const parsed = JSON.parse(content);

    // Validate with Zod schema - ensures all required fields are present with correct types
    const result = CredentialsSchema.safeParse(parsed);
    if (!result.success) {
      debugLog(`Invalid credentials file: ${result.error.message}`, env);
      return null;
    }

    return result.data;
  } catch {
    // Corrupt file or parse error
    return null;
  }
}

/** Actual expiry. Keep the proactive refresh margin out of identity reporting. */
export function isExpired(creds: Credentials): boolean {
  if (!creds.expires_at) return false;
  return !hasFutureExpiry(creds);
}

/** Try to rotate the access token in the five minutes preceding expiry. */
export function needsRefresh(creds: Credentials): boolean {
  if (!creds.expires_at) return false;
  const expiry = Date.parse(creds.expires_at);
  return !Number.isFinite(expiry) || Date.now() >= expiry - 5 * 60_000;
}

// Both CLI implementations take these SQLite file locks. An empty transaction
// holds a crash-released cross-process lock without storing any session data.
async function withSessionLock<T>(path: string, purpose: "refresh" | "write", operation: () => Promise<T>): Promise<T> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, `credentials.${purpose}.sqlite3`), { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 0");
    const deadline = performance.now() + (purpose === "refresh" ? 35_000 : 5_000);
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY" || performance.now() >= deadline) throw error;
        // Synchronous SQLite waiting would block the holder's event loop.
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    return await operation();
  } finally {
    db.close();
  }
}

const credentialMutations = new Map<string, Promise<unknown>>();

function mutateCredentials<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = credentialMutations.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => withSessionLock(path, "write", operation));
  credentialMutations.set(path, next);
  const release = () => {
    if (credentialMutations.get(path) === next) credentialMutations.delete(path);
  };
  void next.then(release, release);
  return next;
}

/**
 * Save credentials to disk
 * Atomic write with temp file to prevent corruption
 */
export async function saveCredentials(creds: Credentials, env = process.env): Promise<void> {
  const path = getCredentialsPath(env);
  return mutateCredentials(path, () => writeCredentials(creds, path));
}

async function writeCredentials(creds: Credentials, path: string): Promise<void> {
  const content = JSON.stringify(creds, null, 2);

  // Ensure credentials directory uses secure permissions
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      await chmod(dir, 0o700);
    } catch {
      // Ignore chmod errors on filesystems that do not support it
    }
  }

  // Write with secure permissions (0o600)
  await atomicWriteFile(path, content, { mode: 0o600 });
}

/**
 * Clear stored credentials (logout)
 */
export async function clearCredentials(env = process.env): Promise<Credentials | null> {
  const path = getCredentialsPath(env);
  return mutateCredentials(path, async () => {
    // Detach exactly one session before any network wait. A later login can
    // safely publish new credentials at the original path during revocation.
    const detached = path + ".logout-" + randomUUID();
    try {
      await rename(path, detached);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
    try {
      return await readCredentialsFile(detached, env);
    } finally {
      await unlink(detached);
    }
  });
}

/**
 * Debug logging helper
 */
function debugLog(message: string, env = process.env): void {
  if (env.JFP_DEBUG) {
    console.error(`[jfp] ${message}`);
  }
}

const AUTH_REQUEST_TIMEOUT_MS = 30_000;

export function getPremiumApiBaseUrl(env: NodeJS.ProcessEnv): string {
  const base = env.JFP_PREMIUM_API_URL ||
    (env.JFP_PREMIUM_URL ? env.JFP_PREMIUM_URL.replace(/\/$/, "") + "/api" : "https://pro.jeffreysprompts.com/api");
  return base.replace(/\/$/, "");
}

/** The revocation endpoint accepts the refresh token directly, even after access expires. */
export async function revokeRefreshToken(token: string, env = process.env): Promise<void> {
  const response = await fetch(getPremiumApiBaseUrl(env) + "/cli/token/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, token_type_hint: "refresh_token" }),
    redirect: "error",
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("Revocation service returned HTTP " + response.status);
  const receipt = await response.json().catch(() => null);
  if (!receipt || typeof receipt !== "object" || !("success" in receipt) || receipt.success !== true) {
    throw new Error("The revocation service did not acknowledge the request");
  }
}

function createTimedSignal(timeoutMs: number, upstream?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();

  if (upstream) {
    if (upstream.aborted) {
      controller.abort();
    } else {
      upstream.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (upstream) {
        upstream.removeEventListener("abort", onAbort);
      }
    },
  };
}

// Keep a temporary outage distinct from a rejected token or invalid response.
const refreshUnavailable = Symbol("refresh unavailable");
type TokenRefresh = string | null | typeof refreshUnavailable;

async function refreshAccessToken(refreshToken: string, env = process.env): Promise<Credentials | null | typeof refreshUnavailable> {
  debugLog("Refreshing access token...", env);
  const refreshUrl = getPremiumApiBaseUrl(env) + "/cli/token/refresh";
  const { signal, cleanup } = createTimedSignal(AUTH_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(refreshUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      redirect: "error",
      body: JSON.stringify({
        refresh_token: refreshToken,
        client_id: "jfp-cli",
      }),
    });

    if (!response.ok) {
      debugLog(`Refresh failed: ${response.status} ${response.statusText}`, env);
      return response.status === 408 || response.status === 429 || response.status >= 500 ? refreshUnavailable : null;
    }

    const data = await response.json();

    // Validate response with Zod schema (refresh_token may be omitted)
    const RefreshResponseSchema = CredentialsSchema.extend({
      refresh_token: z.string().optional(),
    });
    const result = RefreshResponseSchema.safeParse(data);
    if (!result.success) {
      debugLog(`Invalid refresh response: ${result.error.message}`, env);
      return null;
    }

    debugLog(`Refresh successful, new token expires: ${result.data.expires_at}`, env);

    return {
      access_token: result.data.access_token,
      refresh_token: result.data.refresh_token ?? refreshToken, // Keep old refresh token if not provided
      expires_at: result.data.expires_at,
      email: result.data.email,
      tier: result.data.tier,
      user_id: result.data.user_id,
    };
  } catch (err) {
    debugLog(`Refresh error: ${err instanceof Error ? err.message : String(err)}`, env);
    return err instanceof SyntaxError ? null : refreshUnavailable;
  } finally {
    cleanup();
  }
}

// Refresh tokens can rotate after one use. Requests for the same stored session
// share one bounded refresh; each caller keeps its own cancellation deadline.
const pendingRefreshes = new Map<string, {
  accessToken: string;
  refreshToken: string;
  promise: Promise<TokenRefresh>;
}>();

function waitForRefresh(promise: Promise<TokenRefresh>, signal?: AbortSignal): Promise<TokenRefresh> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((token) => {
      signal.removeEventListener("abort", onAbort);
      resolve(token);
    }, (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

function hasFutureExpiry(creds: Credentials): boolean {
  const expiresAt = Date.parse(creds.expires_at);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

async function refreshStoredCredentials(
  creds: Credentials,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<TokenRefresh> {
  const refreshToken = creds.refresh_token;
  if (!refreshToken || signal?.aborted) return null;
  // Keep the destination and API stable even if the caller changes its env
  // while a shared refresh is finishing after that caller's deadline.
  const refreshEnv = { ...env };
  const path = getCredentialsPath(refreshEnv);
  const key = path + "\0" + (refreshEnv.JFP_PREMIUM_API_URL ?? refreshEnv.JFP_PREMIUM_URL ?? "");
  const pending = pendingRefreshes.get(key);
  if (pending?.accessToken === creds.access_token && pending.refreshToken === refreshToken) {
    return waitForRefresh(pending.promise, signal);
  }

  const promise = withSessionLock(path, "refresh", async (): Promise<TokenRefresh> => {
    const latest = await loadCredentials(refreshEnv);
    if (!latest || latest.user_id !== creds.user_id) return null;
    if (latest.access_token !== creds.access_token || latest.refresh_token !== refreshToken) {
      return hasFutureExpiry(latest) ? latest.access_token : null;
    }
    // One cancelled caller must not cancel another caller's rotating-token refresh.
    const refreshed = await refreshAccessToken(refreshToken, refreshEnv);
    if (refreshed === refreshUnavailable) return refreshUnavailable;
    if (!refreshed || refreshed.user_id !== creds.user_id || !hasFutureExpiry(refreshed)) {
      return null;
    }

    // Login/logout can complete during HTTP. Recheck under the shared write lock.
    return mutateCredentials(path, async () => {
      const current = await loadCredentials(refreshEnv);
      if (
        !current || current.user_id !== creds.user_id ||
        current.access_token !== creds.access_token || current.refresh_token !== creds.refresh_token ||
        !hasFutureExpiry(refreshed)
      ) {
        return null;
      }
      await writeCredentials(refreshed, path);
      return refreshed.access_token;
    });
  }).catch((): TokenRefresh => refreshUnavailable).finally(() => {
    if (pendingRefreshes.get(key)?.promise === promise) pendingRefreshes.delete(key);
  });
  pendingRefreshes.set(key, { accessToken: creds.access_token, refreshToken, promise });
  return waitForRefresh(promise, signal);
}

/** Refresh a stored token rejected by the server, even before its local expiry. */
export async function refreshRejectedAccessToken(
  rejectedToken: string,
  env = process.env,
  signal?: AbortSignal,
  expectedUserId?: string
): Promise<string | null> {
  // An explicit environment token must never switch to a stored account.
  if (env.JFP_TOKEN || signal?.aborted) return null;
  const creds = await loadCredentials(env);
  if (!creds || (expectedUserId && creds.user_id !== expectedUserId)) return null;
  if (creds.access_token !== rejectedToken) {
    // A delayed 401 can arrive after another request rotated this same account.
    // Without the original account identity, never switch to different credentials.
    return expectedUserId && hasFutureExpiry(creds) ? creds.access_token : null;
  }
  const refreshed = await refreshStoredCredentials(creds, env, signal);
  return typeof refreshed === "string" ? refreshed : null;
}

/** Access for API calls or, when a stored sign-in gives none, the reason in words for its owner. */
export interface Session {
  token: string | null;
  problem?: string;
}

const SIGN_IN_EXPIRED = "Your sign-in has expired. Run 'jfp login' to sign in again.";
const SIGN_IN_UNREACHABLE = "Your sign-in could not be renewed because the server did not answer. Try again in a moment.";

/**
 * Automatically refreshes if token is expired and refresh token is available
 * Handles environment variable override (for CI/CD)
 */
export async function getSession(env = process.env, signal?: AbortSignal): Promise<Session> {
  if (signal?.aborted) return { token: null };
  // Environment variable takes precedence (for CI/CD)
  if (env.JFP_TOKEN) return { token: env.JFP_TOKEN };

  const creds = await loadCredentials(env);
  if (!creds) return { token: null };

  if (!creds.refresh_token || !needsRefresh(creds)) {
    return hasFutureExpiry(creds) ? { token: creds.access_token } : { token: null, problem: SIGN_IN_EXPIRED };
  }

  const refreshed = await refreshStoredCredentials(creds, env, signal);
  if (typeof refreshed === "string") return { token: refreshed };
  if (signal?.aborted) return { token: null };
  if (refreshed === null) return { token: null, problem: SIGN_IN_EXPIRED };
  if (!hasFutureExpiry(creds)) return { token: null, problem: SIGN_IN_UNREACHABLE };

  // A temporary outage during proactive rotation leaves the old access token
  // usable until expiry. Recheck the session after waiting for the network.
  const current = await loadCredentials(env);
  if (!current || current.user_id !== creds.user_id || current.access_token !== creds.access_token
    || current.refresh_token !== creds.refresh_token || !hasFutureExpiry(current)) return { token: null };
  return { token: current.access_token };
}

/** Access token for API calls, or null if not logged in or refresh fails */
export async function getAccessToken(env = process.env, signal?: AbortSignal): Promise<string | null> {
  return (await getSession(env, signal)).token;
}

/**
 * Check if user is currently logged in
 */
export async function isLoggedIn(env = process.env): Promise<boolean> {
  const token = await getAccessToken(env);
  return token !== null;
}

/**
 * Get current user info if logged in
 * Triggers auto-refresh if token is expired but refresh token is available.
 * Returns null if:
 * - Not logged in
 * - Using JFP_TOKEN env var (no user info available)
 * - Refresh failed and credentials are expired
 */
export async function getCurrentUser(env = process.env): Promise<{ email: string; tier: string; userId: string } | null> {
  if (env.JFP_TOKEN) {
    return null;
  }
  // Trigger auto-refresh if needed (this may update the credentials file).
  const token = await getAccessToken(env);

  // The identity must describe the token returned above. Fresh, short-lived
  // tokens are valid even when they fall inside the proactive refresh buffer.
  const creds = await loadCredentials(env);
  if (!token || !creds || creds.access_token !== token || !hasFutureExpiry(creds)) {
    return null;
  }

  return {
    email: creds.email,
    tier: creds.tier,
    userId: creds.user_id,
  };
}

/**
 * Authenticated fetch wrapper
 * Automatically adds Authorization header with a valid access token
 * Returns null if not logged in (token unavailable or refresh failed)
 */
export async function authenticatedFetch(
  url: string,
  options: RequestInit = {},
  env = process.env
): Promise<Response | null> {
  const token = await getAccessToken(env);

  if (!token) {
    debugLog("No valid token available for authenticated request", env);
    return null;
  }

  const headers = new Headers(options.headers);
  headers.set("Authorization", `Bearer ${token}`);
  const { signal, cleanup } = createTimedSignal(AUTH_REQUEST_TIMEOUT_MS, options.signal ?? undefined);
  try {
    return await fetch(url, {
      ...options,
      headers,
      signal,
    });
  } finally {
    cleanup();
  }
}

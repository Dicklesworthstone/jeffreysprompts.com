/**
 * Authenticated API Client
 *
 * Wraps fetch() to automatically include authentication headers when user is logged in.
 * Falls back gracefully for unauthenticated users.
 */

import { CredentialsSchema, getAccessToken, getCurrentUser, getPremiumApiBaseUrl, loadCredentials, refreshRejectedAccessToken } from "./credentials";

import { libraryAccountFingerprint } from "./offline";

export interface ApiClientOptions {
  /** For account mutations, bind the selected bearer to the initiating library. */
  expectedAccount?: string;
  /** Base URL for API requests */
  baseUrl?: string;
  /** Request timeout in milliseconds */
  timeout?: number;
  /** Environment variables override (for testing) */
  env?: NodeJS.ProcessEnv;
}

export interface ApiResponse<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export interface ApiError {
  message: string;
  code?: string;
  status?: number;
}

const UserProfile = CredentialsSchema.pick({ email: true, tier: true }).extend({
  userId: CredentialsSchema.shape.user_id,
});

/**
 * API Client class that handles authenticated requests
 */
export class ApiClient {
  private baseUrl: string;
  private timeout: number;
  private env: NodeJS.ProcessEnv;
  private expectedAccount?: string;

  constructor(options: ApiClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.expectedAccount = options.expectedAccount;
    this.baseUrl = options.baseUrl ?? getPremiumApiBaseUrl(this.env);
    this.timeout = options.timeout ?? 30000; // 30 second default
  }

  /**
   * Make an authenticated request to the API
   * Automatically includes Authorization header if logged in
   */
  async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<ApiResponse<T>> {
    const url = endpoint.startsWith("http") ? endpoint : `${this.baseUrl}${endpoint}`;

    // Build headers
    const headers = new Headers(options.headers);
    headers.set("Content-Type", "application/json");

    // One deadline covers credentials, the request, and an optional auth retry.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;

    try {
      const token = await getAccessToken(this.env, signal);
      const session = token && !this.env.JFP_TOKEN ? await loadCredentials(this.env) : null;
      const sessionUserId = session && session.access_token === token ? session.user_id : undefined;
      if (this.expectedAccount) {
        const identity = token && this.env.JFP_TOKEN === token ? `token:${token}`
          : sessionUserId ? `user:${sessionUserId}` : null;
        if (!identity || libraryAccountFingerprint(identity, this.env) !== this.expectedAccount) {
          return { ok: false, status: 409, error: "The signed-in account changed before the request." };
        }
      }
      signal.throwIfAborted();
      if (token) headers.set("Authorization", `Bearer ${token}`);

      const send = () => fetch(url, {
        ...options,
        headers: new Headers(headers),
        signal,
      });
      let response = await send();

      // Only a rejected authenticated request is replayed, and only once.
      // Streaming bodies are already consumed and cannot safely be replayed.
      if (response.status === 401 && token && !(options.body instanceof ReadableStream)) {
        const refreshed = await refreshRejectedAccessToken(token, this.env, signal, sessionUserId);
        signal.throwIfAborted();
        if (refreshed && refreshed !== token) {
          await response.body?.cancel();
          headers.set("Authorization", `Bearer ${refreshed}`);
          response = await send();
        }
      }

      // Handle non-JSON responses
      const contentType = response.headers.get("content-type");
      let data: T | undefined;
      let jsonParseError: string | undefined;

      if (contentType?.includes("application/json")) {
        try {
          data = (await response.json()) as T;
        } catch (parseErr) {
          // A cancelled body read is not malformed JSON.
          signal.throwIfAborted();
          // JSON parse failed - capture error for reporting
          jsonParseError = parseErr instanceof Error ? parseErr.message : "Invalid JSON";
        }
      }

      signal.throwIfAborted();

      if (!response.ok) {
        const errorData = data as Record<string, unknown> | undefined;
        const errorField = errorData?.error;
        const messageField = errorData?.message;
        const nestedMessage =
          errorField && typeof errorField === "object" && "message" in errorField
            ? (errorField as { message?: unknown }).message
            : null;
        const errorMessage =
          (typeof errorField === "string" ? errorField : null) ||
          (typeof nestedMessage === "string" ? nestedMessage : null) ||
          (typeof messageField === "string" ? messageField : null) ||
          response.statusText ||
          "Request failed";

        return {
          ok: false,
          status: response.status,
          error: errorMessage,
          data: data as T,
        };
      }

      // If response was OK but JSON parsing failed, return error
      if (jsonParseError && contentType?.includes("application/json")) {
        return {
          ok: false,
          status: response.status,
          error: `Invalid JSON response: ${jsonParseError}`,
        };
      }

      const isUnified =
        data && typeof data === "object" && "ok" in data;
      if (isUnified) {
        const payload = data as { ok?: boolean; data?: unknown; error?: { message?: unknown } };
        if (payload.ok === true && "data" in payload) {
          return {
            ok: true,
            status: response.status,
            data: payload.data as T,
          };
        }
        if (payload.ok === false) {
          const errorMessage =
            typeof payload.error?.message === "string"
              ? payload.error.message
              : response.statusText || "Request failed";
          return {
            ok: false,
            status: response.status,
            error: errorMessage,
            data: data as T,
          };
        }
      }

      return {
        ok: true,
        status: response.status,
        data,
      };
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return {
          ok: false,
          status: 0,
          error: options.signal?.aborted ? "Request cancelled" : "Request timed out",
        };
      }

      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : "Unknown error",
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * GET request
   */
  async get<T>(endpoint: string, options?: RequestInit): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "GET" });
  }

  /**
   * POST request
   */
  async post<T>(
    endpoint: string,
    body?: unknown,
    options?: RequestInit
  ): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      ...options,
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /**
   * PUT request
   */
  async put<T>(
    endpoint: string,
    body?: unknown,
    options?: RequestInit
  ): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      ...options,
      method: "PUT",
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /**
   * DELETE request
   */
  async delete<T>(endpoint: string, options?: RequestInit): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "DELETE" });
  }

  /**
   * Check if the current user is authenticated
   */
  async isAuthenticated(): Promise<boolean> {
    const token = await getAccessToken(this.env);
    return token !== null;
  }

  /**
   * Get current user info (from local credentials)
   */
  async getUser(): Promise<{ email: string; tier: string; userId: string } | null> {
    return getCurrentUser(this.env);
  }

  /**
   * Verify authentication by making a request to the user info endpoint
   * This confirms the token is still valid with the server
   */
  async verifyAuth() {
    const response = await this.get<unknown>("/cli/user");
    if (!response.ok) return { authenticated: false as const, status: response.status };
    const profile = UserProfile.safeParse(response.data);
    if (!profile.success) return { authenticated: false as const, status: response.status };
    return { authenticated: true as const, user: profile.data };
  }
}

/**
 * Default API client instance
 * Use this for most requests
 */
export const apiClient = new ApiClient();

/**
 * Create a new API client with custom options
 */
export function createApiClient(options: ApiClientOptions): ApiClient {
  return new ApiClient(options);
}

/**
 * Helper to check if an error is an authentication error (401)
 */
export function isAuthError(response: ApiResponse<unknown>): boolean {
  return response.status === 401;
}

/**
 * Helper to check if an error is a permission error (403)
 */
export function isPermissionError(response: ApiResponse<unknown>): boolean {
  return response.status === 403;
}

/**
 * Helper to check if an error is a not found error (404)
 */
export function isNotFoundError(response: ApiResponse<unknown>): boolean {
  return response.status === 404;
}

/**
 * Helper to check if request requires premium tier
 * Returns true if response indicates user needs to upgrade
 */
export function requiresPremium(response: ApiResponse<unknown>): boolean {
  return response.status === 403 && (response.error?.toLowerCase().includes("premium") ?? false);
}

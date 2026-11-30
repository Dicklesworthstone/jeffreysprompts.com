import type { Prompt } from "@jeffreysprompts/core/prompts";
import type { LoadedRegistry } from "./registry-loader";
import { ApiClient, isAuthError, isNotFoundError } from "./api-client";
import { loadCredentials } from "./credentials";
import { getLibraryAccount, getOfflinePromptAsPrompt, normalizeSyncedPrompt, toOfflineLibraryPrompt } from "./offline";
import { loadRegistry } from "./registry-loader";

type PromptSource = "local" | "offline" | "api";
type PromptResolutionError =
  | "not_found"
  | "auth_expired"
  | "premium_required"
  | "api_error"
  | "invalid_response"
  | "prompt_content_missing";

interface ResolvePromptOptions {
  env?: NodeJS.ProcessEnv;
  registry?: LoadedRegistry;
}

interface ResolvedPrompt {
  prompt?: Prompt;
  source?: PromptSource;
  error?: PromptResolutionError;
  message?: string;
}

function readDetail(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const data = payload as Record<string, unknown>;
  if (!("prompt" in data)) return data;
  return data.prompt && typeof data.prompt === "object" && !Array.isArray(data.prompt)
    ? data.prompt as Record<string, unknown>
    : null;
}

function isPremiumError(response: { status: number; error?: string }): boolean {
  return response.status === 403 && (response.error?.toLowerCase().includes("premium") ?? false);
}

export async function resolvePromptById(
  promptId: string,
  options: ResolvePromptOptions = {}
): Promise<ResolvedPrompt> {
  const env = options.env ?? process.env;
  const registry = options.registry ?? await loadRegistry(env);
  const localPrompt = registry.prompts.find((prompt) => prompt.id === promptId);

  if (localPrompt) {
    return { prompt: localPrompt, source: "local" };
  }

  const offlinePrompt = getOfflinePromptAsPrompt(promptId, env, await getLibraryAccount(env));
  if (offlinePrompt) {
    return { prompt: offlinePrompt, source: "offline" };
  }

  const hasAuthContext = Boolean(env.JFP_TOKEN) || Boolean(await loadCredentials(env));
  if (!hasAuthContext) {
    return {
      error: "not_found",
      message: `Prompt not found: ${promptId}`,
    };
  }

  const apiClient = new ApiClient({ env });
  const response = await apiClient.get<unknown>(`/cli/prompts/${encodeURIComponent(promptId)}`);

  if (!response.ok) {
    if (isAuthError(response)) {
      return {
        error: "auth_expired",
        message: "Session expired. Please run 'jfp login' again.",
      };
    }

    if (isNotFoundError(response)) {
      return {
        error: "not_found",
        message: `Prompt not found: ${promptId}`,
      };
    }

    if (isPremiumError(response)) {
      return {
        error: "premium_required",
        message: "This prompt requires a premium subscription.",
      };
    }

    return {
      error: "api_error",
      message: response.error || "Failed to load prompt",
    };
  }

  const detail = readDetail(response.data);
  if (!detail || detail.id !== promptId) {
    return { error: "invalid_response", message: "The server did not return the requested prompt." };
  }
  if (typeof detail.content !== "string" || !detail.content.trim()) {
    return { error: "prompt_content_missing", message: "Prompt content is unavailable." };
  }
  const prompt = normalizeSyncedPrompt({
    ...detail,
    title: detail.title ?? promptId,
    // Older detail endpoints do not supply a timestamp. Listing/sync still
    // require the server's timestamps to validate complete downloads.
    saved_at: detail.saved_at ?? detail.updatedAt ?? detail.updated_at ?? detail.createdAt
      ?? detail.created_at ?? detail.created ?? new Date().toISOString(),
  });
  if (!prompt) {
    return { error: "invalid_response", message: "The server returned invalid prompt metadata or template definitions." };
  }
  return { prompt: toOfflineLibraryPrompt(prompt), source: "api" };
}

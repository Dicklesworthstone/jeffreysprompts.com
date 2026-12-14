import type { Prompt } from "@jeffreysprompts/core/prompts";
import type { LoadedRegistry } from "./registry-loader";
import { ApiClient, isAuthError, isNotFoundError } from "./api-client";
import { getPremiumApiBaseUrl } from "./credentials";
import {
  canonicalLibraryId, getLibraryAccount, getOfflinePromptAsPrompt, normalizeSyncedPrompt,
  readOfflineLibrarySnapshot, toOfflineLibraryPrompt,
} from "./offline";
import { loadRegistry } from "./registry-loader";
import { version } from "../../package.json";

export type PromptSource = "local" | "registry" | "cache" | "user" | "premium";
export const PROMPT_SOURCES: readonly PromptSource[] = ["local", "registry", "cache", "user", "premium"];
export function isPromptSource(value: unknown): value is PromptSource {
  return typeof value === "string" && PROMPT_SOURCES.includes(value as PromptSource);
}
export function isCloudPromptId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

type PromptResolutionError =
  | "not_found"
  | "invalid_source"
  | "invalid_id"
  | "invalid_url"
  | "not_authenticated"
  | "account_changed"
  | "offline_scope_unavailable"
  | "auth_expired"
  | "premium_required"
  | "api_error"
  | "invalid_response"
  | "prompt_content_missing";

interface ResolvePromptOptions {
  env?: NodeJS.ProcessEnv;
  registry?: LoadedRegistry;
  promptSource?: string;
  /** Legacy account slugs used by mutations must never adopt a device record. */
  remoteOnly?: boolean;
}

export interface PromptResolutionFailure {
  error: PromptResolutionError;
  message: string;
}

export interface ResolvedPrompt {
  prompt?: Prompt;
  source?: "local" | "offline" | "api";
  promptSource?: PromptSource;
  error?: PromptResolutionError;
  message?: string;
  /** Recheck after terminal/file input and before exposing account documents. */
  checkAccess?: () => Promise<PromptResolutionFailure | null>;
}

function readDetail(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const data = payload as Record<string, unknown>;
  if (!("prompt" in data)) return data;
  return data.prompt && typeof data.prompt === "object" && !Array.isArray(data.prompt)
    ? data.prompt as Record<string, unknown>
    : null;
}

function safeApiBase(env: NodeJS.ProcessEnv): boolean {
  try {
    const url = new URL(getPremiumApiBaseUrl(env));
    return !url.username && !url.password && !url.search && !url.hash
      && (url.protocol === "https:" || (url.protocol === "http:"
        && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

/** Account-authored defaults are text, never permission to open a host file. */
function accountTemplate(prompt: Prompt): Prompt | null {
  if (prompt.variables?.some(variable => variable.type === "file"
    && ["CWD", "PROJECT_NAME", "GIT_BRANCH"].includes(variable.name))) return null;
  return { ...prompt, variables: prompt.variables?.map(variable => variable.type === "file"
    ? { ...variable, default: undefined } : variable) };
}

/** One resolver pins an account across all records in a bulk export. */
export function createPromptResolver(options: ResolvePromptOptions = {}) {
  const env = options.env ?? process.env;
  let registry = options.registry;
  let account: string | null | undefined;
  let cachedLibrary: { snapshot: ReturnType<typeof readOfflineLibrarySnapshot> } | undefined;
  const accountChanged = (): PromptResolutionFailure => ({
    error: "account_changed", message: "The signed-in account changed. Retry for the current account.",
  });
  async function checkAccess(): Promise<PromptResolutionFailure | null> {
    return account && account !== await getLibraryAccount(env) ? accountChanged() : null;
  }
  async function selectAccount(): Promise<PromptResolutionFailure | null> {
    if (account === undefined) account = await getLibraryAccount(env);
    if (!account) return { error: "not_authenticated", message: "Run 'jfp login' or set JFP_TOKEN to select an account prompt." };
    return checkAccess();
  }
  function cached(id: string): ResolvedPrompt {
    cachedLibrary ??= { snapshot: readOfflineLibrarySnapshot(env, account) };
    const snapshot = cachedLibrary.snapshot;
    if (!account || snapshot?.account !== account
      || !["mine", "saved", "pack"].every(scope => snapshot.completeScopes.includes(scope as "mine" | "saved" | "pack"))
      || new Set(snapshot.prompts.map(prompt => prompt.id)).size !== snapshot.prompts.length
      || snapshot.prompts.some(prompt => prompt.promptSource === "registry"
        && (prompt.sources?.length !== 1 || prompt.sources[0] !== "saved"))) {
      return { error: "offline_scope_unavailable", message: "No complete snapshot exists for this account. Run 'jfp sync' online first." };
    }
    const matches = snapshot.prompts.filter(prompt => prompt.id === id);
    if (matches.length !== 1) return { error: matches.length ? "invalid_response" : "not_found", message: `Prompt not found uniquely in the account cache: ${id}` };
    const record = matches[0];
    const template = toOfflineLibraryPrompt(record);
    const prompt = record.promptSource === "registry" ? template : accountTemplate(template);
    return prompt ? { prompt, source: "offline", promptSource: "cache", checkAccess }
      : { error: "invalid_response", message: "The cached prompt contains unsafe file-variable definitions." };
  }
  async function resolve(promptId: string): Promise<ResolvedPrompt> {
    const requested = options.promptSource;
    if (requested !== undefined && !isPromptSource(requested)) {
      return { error: "invalid_source", message: `Choose --prompt-source ${PROMPT_SOURCES.join(", ")}.` };
    }
    const id = canonicalLibraryId(promptId);
    const missing = (): ResolvedPrompt => ({ error: "not_found", message: `Prompt not found${requested ? ` in ${requested}` : ""}: ${id}` });
    if (requested === "user" || requested === "premium") {
      if (!isCloudPromptId(id)) return { error: "invalid_id", message: "An account prompt ID must be a UUID." };
    }
    if (requested === "cache") {
      const failure = await selectAccount();
      if (failure) return failure;
      return cached(id);
    }
    if (!options.remoteOnly && requested !== "user" && requested !== "premium") {
      if (requested === "registry" || requested === "local") {
        const layer = requested === "registry" ? registry?.publicPrompts : registry?.localCatalogPrompts;
        const prompts = layer ?? (await loadRegistry(env, {
          offline: true, includeAccountCache: false, includeLocalPrompts: requested !== "registry",
        })).prompts;
        const prompt = prompts.find(prompt => prompt.id === id);
        return prompt ? { prompt, source: "local", promptSource: requested } : missing();
      }
      registry ??= await loadRegistry(env);
      const prompt = registry.prompts.find(prompt => prompt.id === id);
      const publicOrLocal = registry.localCatalogPrompts?.find(prompt => prompt.id === id);
      if (publicOrLocal) return { prompt: publicOrLocal, source: "local" };
      // Retain legacy offline/local lookup. Authenticated UUIDs are current
      // account documents: stale synced bodies must not shadow live discovery.
      if (prompt && (!isCloudPromptId(id) || !await getLibraryAccount(env))) {
        return { prompt, source: "local" };
      }
      const selected = await getLibraryAccount(env);
      const offlinePrompt = getOfflinePromptAsPrompt(id, env, selected);
      if (offlinePrompt && (!isCloudPromptId(id) || !selected)) {
        return { prompt: offlinePrompt, source: "offline" };
      }
      if (!selected) return missing();
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id)) {
      return { error: "invalid_id", message: "The account prompt ID contains unsupported characters." };
    }
    if (!safeApiBase(env)) return { error: "invalid_url", message: "The premium API must use HTTPS (or loopback HTTP) without credentials, query, or fragment." };
    const failure = await selectAccount();
    if (failure) return failure;
    const apiClient = new ApiClient({ env, expectedAccount: account! });
    const querySource = requested === "user" || requested === "premium" ? requested
      : isCloudPromptId(id) ? "user" : undefined;
    const fetchDetail = (source?: "user" | "premium") => apiClient.get<unknown>(
      `/cli/prompts/${encodeURIComponent(id)}${source ? `?source=${source}` : ""}`,
      { redirect: "error", headers: { "User-Agent": `jeffreysprompts.com/jfp/${version}` } },
    );
    let source = querySource;
    let response = await fetchDetail(source);
    let changed = await checkAccess();
    if (changed) return changed;
    if (requested === undefined && source === "user" && isNotFoundError(response)) {
      source = "premium";
      response = await fetchDetail(source);
      changed = await checkAccess();
      if (changed) return changed;
    }
    if (!response.ok) {
      if (isAuthError(response) || response.status === 409) return {
        error: "auth_expired", message: "The account session is unavailable or expired. Run 'jfp login' again.",
      };
      if (isNotFoundError(response)) return missing();
      if (response.status === 403) return { error: "premium_required", message: "The account does not have access to this prompt." };
      if (requested === undefined && !options.remoteOnly && (response.status === 0 || response.status >= 500)) {
        const fallback = cached(id);
        if (fallback.prompt) return fallback;
      }
      return { error: response.status >= 200 && response.status < 300 ? "invalid_response" : "api_error", message: "Failed to load the requested account prompt. Retry the request." };
    }
    const detail = readDetail(response.data);
    if (!detail || typeof detail.id !== "string" || canonicalLibraryId(detail.id) !== id
      || (source !== undefined && detail.source !== source)
      || (detail.promptSource !== undefined && detail.promptSource !== (source ?? detail.source))) {
      return { error: "invalid_response", message: "The server returned a different prompt or document source." };
    }
    if (typeof detail.content !== "string" || !detail.content.trim()) {
      return { error: "prompt_content_missing", message: "Prompt content is unavailable." };
    }
    const record = normalizeSyncedPrompt({
      ...detail, id, title: detail.title ?? id,
      saved_at: detail.saved_at ?? detail.updatedAt ?? detail.updated_at ?? detail.createdAt
        ?? detail.created_at ?? detail.created ?? new Date().toISOString(),
    });
    const converted = record ? toOfflineLibraryPrompt(record) : null;
    // Legacy account endpoints may use slugs and omit origin metadata. Their
    // bodies are still remote documents and cannot authorize reading a path.
    const prompt = converted ? accountTemplate(converted) : null;
    if (!prompt) return { error: "invalid_response", message: "The server returned invalid prompt metadata or template definitions." };
    return { prompt, source: "api", promptSource: source, checkAccess };
  }
  return { resolve, checkAccess };
}

export function resolvePromptById(promptId: string, options: ResolvePromptOptions = {}): Promise<ResolvedPrompt> {
  return createPromptResolver(options).resolve(promptId);
}

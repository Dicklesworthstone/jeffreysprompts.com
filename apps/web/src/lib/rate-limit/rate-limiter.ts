/**
 * Fixed-window rate limiting for API endpoints.
 *
 * Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to share quotas
 * across serverless instances and deployments. Redis checks are atomic.
 * Without either setting, bounded in-memory buckets provide local protection.
 * Once Redis is configured, errors and incomplete configuration deny requests;
 * falling back to a fresh local counter would let callers bypass their quota.
 */

import { createHash } from "node:crypto";

export interface RateLimitConfig {
  /** Time window in milliseconds */
  windowMs: number;
  /** Maximum requests allowed per window */
  maxRequests: number;
  /** Maximum number of active key buckets kept in memory */
  maxBuckets?: number;
  /** Stable namespace. Instances with the same name and limits share quotas in Redis. */
  name?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
  /** The shared backend could not establish a quota; this is not exhaustion. */
  backendUnavailable?: boolean;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * In-memory rate limiter implementation.
 *
 * Note: This resets on serverless cold starts and deployments.
 * For production use with stronger guarantees, use Upstash Redis.
 */
class InMemoryRateLimiter {
  private buckets = new Map<string, Bucket>();
  private config: RateLimitConfig;
  private maxBuckets: number;
  private lastPrune = 0;
  private pruneInterval = 60_000; // Prune expired buckets every minute
  private nextExpiry = Infinity;

  constructor(config: RateLimitConfig) {
    this.config = config;
    this.maxBuckets = Math.max(1, config.maxBuckets ?? 10_000);
  }

  private prune(now: number, force = false): void {
    // At capacity, unknown keys are rejected in constant time until a bucket
    // can actually expire. Scanning every live bucket for every new key would
    // turn the memory bound into an expensive request amplification.
    if (now < this.nextExpiry) return;
    if (!force && now - this.lastPrune < this.pruneInterval) return;
    this.lastPrune = now;
    this.nextExpiry = Infinity;

    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(key);
      } else {
        this.nextExpiry = Math.min(this.nextExpiry, bucket.resetAt);
      }
    }
  }

  private getBucket(key: string, now: number): Bucket | null {
    const existing = this.buckets.get(key);
    if (existing && now < existing.resetAt) {
      return existing;
    }

    if (!existing && this.buckets.size >= this.maxBuckets) {
      this.prune(now, true);
      // Never discard an active quota to admit a new key. Otherwise cycling
      // cookies, email addresses or share codes reopens exhausted quotas.
      if (this.buckets.size >= this.maxBuckets) return null;
    }

    const bucket: Bucket = {
      count: 0,
      resetAt: now + this.config.windowMs,
    };
    this.buckets.set(key, bucket);
    this.nextExpiry = Math.min(this.nextExpiry, bucket.resetAt);
    return bucket;
  }

  private capacityLimit(now: number): RateLimitResult {
    return {
      allowed: false,
      remaining: 0,
      resetAt: this.nextExpiry,
      retryAfterSeconds: Math.max(1, Math.ceil((this.nextExpiry - now) / 1000)),
    };
  }

  async check(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    this.prune(now);

    const bucket = this.getBucket(key, now);
    if (!bucket) return this.capacityLimit(now);
    bucket.count += 1;

    const allowed = bucket.count <= this.config.maxRequests;
    const remaining = Math.max(0, this.config.maxRequests - bucket.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

    return {
      allowed,
      remaining,
      resetAt: bucket.resetAt,
      retryAfterSeconds,
    };
  }

  /**
   * Check without incrementing the counter.
   * Useful for displaying rate limit status.
   */
  async peek(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (!existing || now >= existing.resetAt) {
      if (!existing && this.buckets.size >= this.maxBuckets) {
        this.prune(now, true);
        if (this.buckets.size >= this.maxBuckets) return this.capacityLimit(now);
      }
      return {
        allowed: true,
        remaining: this.config.maxRequests,
        resetAt: now + this.config.windowMs,
        retryAfterSeconds: 0,
      };
    }

    const remaining = Math.max(0, this.config.maxRequests - existing.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));

    return {
      allowed: existing.count <= this.config.maxRequests,
      remaining,
      resetAt: existing.resetAt,
      retryAfterSeconds,
    };
  }
}

export interface RateLimiter {
  check(key: string): Promise<RateLimitResult>;
  peek(key: string): Promise<RateLimitResult>;
}

const REDIS_TIMEOUT_MS = 2_000;
const BACKEND_RETRY_SECONDS = 5;

// EVAL keeps the increment, initial expiry and TTL read indivisible. Existing
// windows are never extended by later requests, including rejected requests.
// A counter missing its expiry is repaired without resetting its count.
const RATE_LIMIT_SCRIPT = [
  "local count",
  "if ARGV[2] == '1' then",
  "  count = redis.call('INCR', KEYS[1])",
  "else",
  "  count = tonumber(redis.call('GET', KEYS[1])) or 0",
  "end",
  "local ttl = redis.call('PTTL', KEYS[1])",
  "if ARGV[2] == '1' and ttl < 0 then",
  "  redis.call('PEXPIRE', KEYS[1], ARGV[1])",
  "  ttl = tonumber(ARGV[1])",
  "end",
  "return {count, ttl}",
].join("\n");

function backendUnavailable(): RateLimitResult {
  return {
    allowed: false,
    remaining: 0,
    resetAt: Date.now() + BACKEND_RETRY_SECONDS * 1000,
    retryAfterSeconds: BACKEND_RETRY_SECONDS,
    backendUnavailable: true,
  };
}

class RedisRateLimiter implements RateLimiter {
  private endpoint: string | null = null;
  private token: string;
  private namespace: string;

  constructor(
    private config: RateLimitConfig,
    url: string | undefined,
    token: string | undefined
  ) {
    this.token = token?.trim() ?? "";
    this.namespace = JSON.stringify([
      config.name ?? "default",
      config.windowMs,
      config.maxRequests,
    ]);

    // A missing token, malformed endpoint or insecure URL is a configuration
    // failure, never a reason to silently switch to independent local quotas.
    if (url && this.token) {
      try {
        const parsed = new URL(url.trim());
        if (
          parsed.protocol === "https:" &&
          !parsed.username &&
          !parsed.password &&
          !parsed.search &&
          !parsed.hash
        ) {
          this.endpoint = parsed.toString().replace(/\/+$/, "");
        }
      } catch {
        // check()/peek() fail closed until configuration is repaired.
      }
    }
  }

  private async execute(key: string, increment: boolean): Promise<RateLimitResult> {
    if (!this.endpoint) return backendUnavailable();

    // Fixed-size hashes keep raw client IPs, emails and visitor IDs out of Redis
    // keys. JSON encoding prevents ambiguous namespace/identity concatenations.
    const redisKey =
      "jfp:rate-limit:v1:" +
      createHash("sha256").update(JSON.stringify([this.namespace, key])).digest("hex");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + this.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([
          "EVAL",
          RATE_LIMIT_SCRIPT,
          1,
          redisKey,
          this.config.windowMs,
          increment ? "1" : "0",
        ]),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) return backendUnavailable();

      const payload: unknown = await response.json();
      if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        "error" in payload ||
        !("result" in payload) ||
        !Array.isArray(payload.result) ||
        payload.result.length !== 2
      ) {
        return backendUnavailable();
      }

      const [count, ttl] = payload.result as unknown[];
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < (increment ? 1 : 0) ||
        typeof ttl !== "number" ||
        !Number.isSafeInteger(ttl)
      ) {
        return backendUnavailable();
      }

      // PTTL = -2 means the key is absent. Only a read-only peek can legitimately
      // return that result; a check must have created a counter and expiry.
      if (!increment && count === 0 && ttl === -2) {
        return {
          allowed: true,
          remaining: this.config.maxRequests,
          resetAt: Date.now() + this.config.windowMs,
          retryAfterSeconds: 0,
        };
      }
      if (count === 0 || ttl < 0 || ttl > this.config.windowMs) return backendUnavailable();

      return {
        allowed: count <= this.config.maxRequests,
        remaining: Math.max(0, this.config.maxRequests - count),
        resetAt: Date.now() + ttl,
        retryAfterSeconds: Math.max(1, Math.ceil(ttl / 1000)),
      };
    } catch {
      // A timeout may occur after Redis has counted the attempt. Retrying the
      // write or using a local bucket could miscount it, so deny this request.
      return backendUnavailable();
    } finally {
      clearTimeout(timeout);
    }
  }

  check(key: string): Promise<RateLimitResult> {
    return this.execute(key, true);
  }

  peek(key: string): Promise<RateLimitResult> {
    return this.execute(key, false);
  }
}

/**
 * Create a limiter with local buckets when Redis is unconfigured, or shared
 * Redis quotas when either REST setting is present. Partially configured
 * Redis also fails closed so a missing secret cannot disable protection.
 */
export function createRateLimiter(config: RateLimitConfig): RateLimiter {
  if (
    !Number.isSafeInteger(config.windowMs) ||
    config.windowMs <= 0 ||
    !Number.isSafeInteger(config.maxRequests) ||
    config.maxRequests < 0
  ) {
    throw new Error("Rate limits require a positive safe-integer windowMs and nonnegative maxRequests.");
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url === undefined && token === undefined) {
    return new InMemoryRateLimiter(config);
  }
  return new RedisRateLimiter(config, url, token);
}

/**
 * Combine multiple rate limit checks. Returns the most restrictive result.
 * Useful for applying both IP and email-based limits.
 *
 * Note: All limiters are checked (and incremented) in parallel, even if one
 * would deny. This is intentional - we want to track all attempts.
 */
export async function checkMultipleLimits(
  checks: Array<{ limiter: RateLimiter; key: string }>
): Promise<RateLimitResult> {
  if (checks.length === 0) {
    // No limiters configured - allow everything
    return {
      allowed: true,
      remaining: Infinity,
      resetAt: Date.now(),
      retryAfterSeconds: 0,
    };
  }

  const results = await Promise.all(checks.map(({ limiter, key }) => limiter.check(key)));

  // If any limiter denies, return the one with the longest wait time
  const deniedResults = results.filter((r) => !r.allowed);
  if (deniedResults.length > 0) {
    return deniedResults.reduce((maxWait, r) =>
      r.retryAfterSeconds > maxWait.retryAfterSeconds ? r : maxWait
    );
  }

  // All allowed - return the one with fewest remaining
  return results.reduce((min, r) => (r.remaining < min.remaining ? r : min));
}

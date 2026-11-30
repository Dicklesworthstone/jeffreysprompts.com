import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { NextResponse, type NextRequest } from "next/server";

export const USER_ID_COOKIE_NAME = "jfp_uid";
const MAX_USER_ID_LENGTH = 200;
const USER_ID_COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year
const MISSING_SECRET_MESSAGE =
  "Missing JFP_USER_ID_SECRET (or JFP_ANON_ID_SECRET) in production. Configure a stable private signing secret; public deployment metadata cannot authenticate anonymous users.";

let ephemeralSecret: Buffer | null = null;
let warnedMissingSecret = false;
let reportedConfigurationError = false;

export class UserIdConfigurationError extends Error {
  constructor() {
    super(MISSING_SECRET_MESSAGE);
    this.name = "UserIdConfigurationError";
  }
}

function getSecret(): Buffer {
  const primarySecret = process.env.JFP_USER_ID_SECRET;
  const aliasSecret = process.env.JFP_ANON_ID_SECRET;
  // Preserve the exact bytes of configured keys. Whitespace-only values are
  // missing configuration, never a predictable signing key.
  const configuredSecret = primarySecret?.trim() ? primarySecret
    : aliasSecret?.trim() ? aliasSecret : undefined;
  if (configuredSecret) return Buffer.from(configuredSecret, "utf8");

  // Hostnames, project IDs and deployment IDs are public identifiers, not
  // secrets. Never verify or issue ownership cookies using those values.
  if (process.env.NODE_ENV === "production") {
    if (!reportedConfigurationError) {
      reportedConfigurationError = true;
      console.error(MISSING_SECRET_MESSAGE);
    }
    throw new UserIdConfigurationError();
  }

  if (!ephemeralSecret) ephemeralSecret = randomBytes(32);
  if (!warnedMissingSecret) {
    warnedMissingSecret = true;
    console.warn(
      "JFP_USER_ID_SECRET is not set. Using an ephemeral secret in non-production; anonymous user IDs will reset when the process restarts."
    );
  }
  return ephemeralSecret;
}

function toBase64Url(value: Buffer): string {
  return value
    .toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function signValue(value: string, purpose: string): string {
  return toBase64Url(
    createHmac("sha256", getSecret()).update(`${purpose}:${value}`).digest()
  );
}

function isValidUserId(userId: string): boolean {
  if (!userId) return false;
  if (userId.length > MAX_USER_ID_LENGTH) return false;
  return userId.trim() === userId;
}

function createUserId(): string {
  try {
    return randomUUID();
  } catch {
    return randomBytes(16).toString("hex");
  }
}

export function createUserIdCookieValue(userId: string): string {
  return createSignedToken(userId, "user-id");
}

export function createSignedToken(value: string, purpose: string): string {
  return `${value}.${signValue(value, purpose)}`;
}

export function parseSignedToken(
  value: string | null | undefined,
  purpose: string,
  validateValue?: (value: string) => boolean
): string | null {
  if (!value) return null;
  const token = value.trim();
  if (!token) return null;

  const splitAt = token.lastIndexOf(".");
  if (splitAt <= 0) return null;

  const payload = token.slice(0, splitAt);
  const signature = token.slice(splitAt + 1);

  if (!signature) return null;
  if (validateValue && !validateValue(payload)) return null;

  const expected = signValue(payload, purpose);
  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);

  if (sigBuf.length !== expectedBuf.length) return null;

  try {
    if (!timingSafeEqual(sigBuf, expectedBuf)) return null;
  } catch {
    return null;
  }

  return payload;
}

export function parseUserIdCookie(value?: string | null): string | null {
  return parseSignedToken(value, "user-id", isValidUserId);
}

export function getUserIdFromRequest(request: NextRequest): string | null {
  const cookie = request.cookies.get(USER_ID_COOKIE_NAME)?.value;
  if (cookie) return parseUserIdCookie(cookie);

  const header = request.headers.get("cookie");
  if (!header) return null;

  const parts = header.split(";").map((part) => part.trim());
  for (const part of parts) {
    if (!part.startsWith(`${USER_ID_COOKIE_NAME}=`)) continue;
    const value = part.slice(USER_ID_COOKIE_NAME.length + 1);
    return parseUserIdCookie(value);
  }

  return null;
}

export function getOrCreateUserId(
  request: NextRequest
): {
  userId: string;
  cookie?: {
    name: string;
    value: string;
    options: {
      httpOnly: true;
      sameSite: "lax";
      secure: boolean;
      path: "/";
      maxAge: number;
    };
  };
} {
  const existing = getUserIdFromRequest(request);
  if (existing) return { userId: existing };

  const userId = createUserId();
  const value = createUserIdCookieValue(userId);

  return {
    userId,
    cookie: {
      name: USER_ID_COOKIE_NAME,
      value,
      options: {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        maxAge: USER_ID_COOKIE_MAX_AGE,
      },
    },
  };
}

/** Fail predictably when production cannot safely authenticate anonymous users. */
export function withUserId<Args extends unknown[]>(
  handler: (...args: Args) => Promise<NextResponse>
): (...args: Args) => Promise<NextResponse> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (!(error instanceof UserIdConfigurationError)) throw error;
      return NextResponse.json(
        {
          error: "identity_unavailable",
          message: "This service is temporarily unavailable. Please try again later.",
        },
        {
          status: 503,
          headers: {
            "Cache-Control": "private, no-store, max-age=0",
            "Retry-After": "60",
          },
        }
      );
    }
  };
}

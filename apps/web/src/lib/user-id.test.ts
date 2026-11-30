import { createHmac } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUserIdCookieValue, parseUserIdCookie } from "./user-id";

describe("user-id", () => {
  describe("createUserIdCookieValue + parseUserIdCookie roundtrip", () => {
    it("creates and parses a valid cookie value", () => {
      const userId = "test-user-123";
      const cookieValue = createUserIdCookieValue(userId);
      const parsed = parseUserIdCookie(cookieValue);

      expect(parsed).toBe(userId);
    });

    it("works with UUID-style user IDs", () => {
      const userId = "550e8400-e29b-41d4-a716-446655440000";
      const cookieValue = createUserIdCookieValue(userId);
      const parsed = parseUserIdCookie(cookieValue);

      expect(parsed).toBe(userId);
    });

    it("produces different signatures for different user IDs", () => {
      const cookie1 = createUserIdCookieValue("user-1");
      const cookie2 = createUserIdCookieValue("user-2");

      expect(cookie1).not.toBe(cookie2);
    });
  });

  describe("parseUserIdCookie", () => {
    it("returns null for empty input", () => {
      expect(parseUserIdCookie("")).toBeNull();
      expect(parseUserIdCookie(null)).toBeNull();
      expect(parseUserIdCookie(undefined)).toBeNull();
    });

    it("returns null for whitespace-only input", () => {
      expect(parseUserIdCookie("   ")).toBeNull();
    });

    it("returns null for value without a dot separator", () => {
      expect(parseUserIdCookie("no-dot-here")).toBeNull();
    });

    it("returns null when signature is empty", () => {
      expect(parseUserIdCookie("user-id.")).toBeNull();
    });

    it("returns null for tampered user ID", () => {
      const validCookie = createUserIdCookieValue("original-user");
      // Tamper with the user ID portion
      const tampered = "tampered-user" + validCookie.slice(validCookie.indexOf("."));
      expect(parseUserIdCookie(tampered)).toBeNull();
    });

    it("returns null for tampered signature", () => {
      const validCookie = createUserIdCookieValue("user-123");
      // Tamper with the signature
      const tampered = validCookie.slice(0, validCookie.lastIndexOf(".") + 1) + "invalidsig";
      expect(parseUserIdCookie(tampered)).toBeNull();
    });

    it("returns null for oversized user ID", () => {
      const longId = "x".repeat(201);
      const cookieValue = longId + ".fakesig";
      expect(parseUserIdCookie(cookieValue)).toBeNull();
    });

    it("returns null for user ID with leading/trailing whitespace", () => {
      // The validator checks userId.trim() === userId
      const cookieValue = " user-with-spaces .sig";
      expect(parseUserIdCookie(cookieValue)).toBeNull();
    });
  });

  describe("createUserIdCookieValue", () => {
    it("produces format userId.signature", () => {
      const cookie = createUserIdCookieValue("my-user");
      // There should be at least 2 parts (userId and signature)
      // Note: UUID user IDs don't contain dots, so splitting on last dot works
      const lastDot = cookie.lastIndexOf(".");
      expect(lastDot).toBeGreaterThan(0);
      expect(cookie.slice(0, lastDot)).toBe("my-user");
      expect(cookie.slice(lastDot + 1).length).toBeGreaterThan(0);
    });

    it("signature is base64url encoded (no +, /, or =)", () => {
      const cookie = createUserIdCookieValue("test-base64url");
      const signature = cookie.slice(cookie.lastIndexOf(".") + 1);
      expect(signature).not.toMatch(/[+/=]/);
    });
  });

  describe("secret configuration", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    function configureProduction(secret?: string) {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("JFP_USER_ID_SECRET", secret);
      vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_public");
      vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "jeffreysprompts.com");
      vi.stubEnv("VERCEL_PROJECT_ID", undefined);
      vi.stubEnv("VERCEL_ORG_ID", undefined);
      vi.resetModules();
    }

    it.each([undefined, "", " \t "])(
      "fails closed with a missing or blank private secret (%j), even on Vercel",
      async (secret) => {
        configureProduction(secret);
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const userIdModule = await import("./user-id");
        expect(() => userIdModule.createUserIdCookieValue("test-user")).toThrow(
          userIdModule.UserIdConfigurationError
        );
        expect(() => userIdModule.parseUserIdCookie("victim.fake-signature")).toThrow(
          userIdModule.UserIdConfigurationError
        );
        expect(log).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("JFP_USER_ID_SECRET"));
      }
    );

    it("rejects attacker-crafted signatures made from public deployment metadata", async () => {
      configureProduction("test-private-production-key");
      const userIdModule = await import("./user-id");
      for (const publicKey of [
        "vercel-project:jeffreysprompts.com",
        "vercel-project:team_public:prj_public:jeffreysprompts.com",
        "vercel-deployment:jeffreysprompts.com:dpl_public",
      ]) {
        const signature = createHmac("sha256", publicKey)
          .update("user-id:victim").digest("base64url");
        expect(userIdModule.parseUserIdCookie("victim." + signature)).toBeNull();
      }
    });

    it("preserves exact configured key bytes and cookies across deployment changes", async () => {
      const secret = " test-private-production-key ";
      configureProduction(secret);
      const firstDeployment = await import("./user-id");
      const cookieValue = firstDeployment.createUserIdCookieValue("test-user");
      const expectedSignature = createHmac("sha256", secret)
        .update("user-id:test-user").digest("base64url");
      expect(cookieValue).toBe("test-user." + expectedSignature);

      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_next");
      vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "new-public-host.example");
      vi.resetModules();
      const secondDeployment = await import("./user-id");
      expect(secondDeployment.parseUserIdCookie(cookieValue)).toBe("test-user");
    });

    it("accepts the private alias when primary is blank and gives primary precedence", async () => {
      configureProduction(" ");
      vi.stubEnv("JFP_ANON_ID_SECRET", "test-private-alias");
      const userIdModule = await import("./user-id");
      const cookieValue = userIdModule.createUserIdCookieValue("test-user");
      expect(userIdModule.parseUserIdCookie(cookieValue)).toBe("test-user");
      const aliasSignature = createHmac("sha256", "test-private-alias")
        .update("user-id:test-user").digest("base64url");
      expect(cookieValue).toBe("test-user." + aliasSignature);

      vi.stubEnv("JFP_USER_ID_SECRET", "test-private-primary");
      expect(userIdModule.parseUserIdCookie(cookieValue)).toBeNull();
    });

    it("uses a random process-local development key without private configuration", async () => {
      configureProduction();
      vi.stubEnv("NODE_ENV", "development");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const firstProcess = await import("./user-id");
      const cookieValue = firstProcess.createUserIdCookieValue("test-user");
      expect(firstProcess.parseUserIdCookie(cookieValue)).toBe("test-user");

      vi.resetModules();
      const secondProcess = await import("./user-id");
      expect(secondProcess.parseUserIdCookie(cookieValue)).toBeNull();
      const nextCookie = secondProcess.createUserIdCookieValue("test-user");
      expect(secondProcess.parseUserIdCookie(nextCookie)).toBe("test-user");
    });

    it("returns a generic, non-cacheable 503 for configuration errors only", async () => {
      configureProduction();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { withUserId, getOrCreateUserId } = await import("./user-id");
      const handler = withUserId(async (request: NextRequest, label: string) => {
        const { userId } = getOrCreateUserId(request);
        return NextResponse.json({ userId, label });
      });
      const response = await handler(new NextRequest("http://localhost"), "test");
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("retry-after")).toBe("60");
      expect(response.cookies.get("jfp_uid")).toBeUndefined();
      expect(await response.json()).toEqual({
        error: "identity_unavailable",
        message: "This service is temporarily unavailable. Please try again later.",
      });

      const unrelatedError = new Error("unrelated failure");
      await expect(withUserId(async () => { throw unrelatedError; })()).rejects.toBe(unrelatedError);
    });

    it("keeps public requests without cookies available when no secret is configured", async () => {
      configureProduction();
      const { withUserId, getUserIdFromRequest } = await import("./user-id");
      const handler = withUserId(async (request: NextRequest) => {
        return NextResponse.json({ userId: getUserIdFromRequest(request) });
      });
      const response = await handler(new NextRequest("http://localhost"));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ userId: null });
    });
  });
});

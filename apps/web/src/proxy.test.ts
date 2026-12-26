// @vitest-environment node
import "next/dist/server/node-environment-baseline";
import {
  getRedirectUrl,
  unstable_doesMiddlewareMatch,
  unstable_getResponseFromNextConfig,
} from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";
import { config } from "./proxy";

// The matcher runs in Next before next-intl's handler is invoked.
vi.mock("next-intl/middleware", () => ({ default: () => () => undefined }));

describe("locale proxy routing", () => {
  it.each(["/offline.html", "/offline-prompt-editor.js", "/service-worker.js", "/sw.js", "/registry.json", "/registry.manifest.json"])(
    "serves %s directly even with a non-default locale cookie", (url) => {
      expect(unstable_doesMiddlewareMatch({ config, url, cookies: { NEXT_LOCALE: "fr" } })).toBe(false);
    }
  );

  it.each(["/", "/prompts/idea-wizard", "/es/bundles/getting-started", "/registry.json-help"])(
    "still localizes %s", (url) => {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  );
});

describe("redirects", () => {
  const redirectOf = async (url: string) =>
    getRedirectUrl(await unstable_getResponseFromNextConfig({ url, nextConfig }));

  it.each([
    ["without", undefined, { "/roadmap/feat-001": "/contact", "/status": "/contact", "/settings/shared": "/settings" }],
    ["with", "set", { "/roadmap/feat-001": null, "/status": null, "/settings/shared": null }],
  ] as const)("sends pages that need storage elsewhere only on a production site %s it", async (_, redis, expected) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", redis);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", redis);
    vi.resetModules();
    try {
      const { default: production } = await import("../next.config");
      expect(production.env?.JFP_NO_STORAGE).toBe(redis ? "" : "1");
      const pages = { ...expected, "/referrals": "/pricing", "/r/abc": "/" };
      for (const [path, target] of Object.entries(pages)) {
        const url = `https://jeffreysprompts.com${path}`;
        const response = await unstable_getResponseFromNextConfig({ url, nextConfig: production });
        expect(getRedirectUrl(response)).toBe(target && `https://jeffreysprompts.com${target}`);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["/", "/help/cli/basic-usage", "/de/prompts/idea-wizard?tab=raw", "/sitemap.xml"])(
    "sends %s to the main address", async (path) => {
      expect(await redirectOf(`https://jeffreyspromptscom.vercel.app${path}`)).toBe(
        `https://jeffreysprompts.com${path}`
      );
    }
  );

  it.each([
    "https://jeffreysprompts.com/help",
    "https://jeffreyspromptscom.vercel.app/api/prompts",
    "https://jeffreyspromptscom.vercel.app/_next/static/chunks/a.js",
  ])("leaves %s alone", async (url) => {
    expect(await redirectOf(url)).toBeNull();
  });

  it("sends /prompts to the list on the home page", async () => {
    expect(await redirectOf("https://jeffreysprompts.com/prompts")).toBe("https://jeffreysprompts.com/#prompts-section");
  });

  it.each([
    ["/zh", "/"],
    ["/zh/help/cli/installation", "/help/cli/installation"],
    ["/fr/prompts", "/prompts"],
    ["/de/prompts/idea-wizard?tab=raw", "/prompts/idea-wizard?tab=raw"],
  ])("sends %s, which was never translated, to the English page", async (from, to) => {
    expect(await redirectOf(`https://jeffreysprompts.com${from}`)).toBe(`https://jeffreysprompts.com${to}`);
  });

  it("keeps a prompt's own page", async () => {
    expect(await redirectOf("https://jeffreysprompts.com/prompts/idea-wizard")).toBeNull();
  });
});

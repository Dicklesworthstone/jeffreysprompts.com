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

  it.each([
    ["/prompts", "/#prompts-section"],
    ["/zh/prompts", "/zh#prompts-section"],
  ])("sends %s to the list on the home page", async (from, to) => {
    expect(await redirectOf(`https://jeffreysprompts.com${from}`)).toBe(`https://jeffreysprompts.com${to}`);
  });

  it("keeps a prompt's own page", async () => {
    expect(await redirectOf("https://jeffreysprompts.com/prompts/idea-wizard")).toBeNull();
  });
});

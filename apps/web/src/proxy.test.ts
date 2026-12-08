// @vitest-environment node
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";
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

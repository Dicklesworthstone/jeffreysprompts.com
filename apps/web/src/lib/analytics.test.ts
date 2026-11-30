/**
 * Tests for analytics.ts — event tracking utilities
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { trackEvent, trackGaEvent, trackPageView } from "./analytics";

describe("analytics", () => {

  beforeEach(() => {
    // Reset window mocks
    vi.stubGlobal("location", new URL("https://jeffreysprompts.com/search?q=private-brief#draft"));
    delete (window as unknown as Record<string, unknown>).plausible;
    delete (window as unknown as Record<string, unknown>).gtag;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("trackEvent", () => {
    it("calls plausible when available", () => {
      const plausible = vi.fn();
      (window as unknown as Record<string, unknown>).plausible = plausible;

      trackEvent("prompt_copy", { id: "p1" });

      expect(plausible).toHaveBeenCalledWith("prompt_copy", {
        url: "https://jeffreysprompts.com/search",
        props: { id: "p1" },
      });
    });

    it("does not throw when plausible is unavailable", () => {
      expect(() => trackEvent("prompt_view")).not.toThrow();
    });

    it("sends only search metrics to Plausible and GA", () => {
      vi.stubEnv("NEXT_PUBLIC_GA_MEASUREMENT_ID", "G-TEST");
      const gtag = vi.fn();
      (window as unknown as Record<string, unknown>).gtag = gtag;
      const plausible = vi.fn();
      (window as unknown as Record<string, unknown>).plausible = plausible;

      trackEvent("search", { query: "private-brief", queryLength: 13, resultCount: 2, filter: undefined });

      expect(plausible).toHaveBeenCalledWith("search", {
        url: "https://jeffreysprompts.com/search",
        props: { queryLength: 13, resultCount: 2 },
      });
      expect(gtag).toHaveBeenCalledWith("event", "search", expect.objectContaining({
        page_location: "https://jeffreysprompts.com/search", queryLength: 13, resultCount: 2,
      }));
      expect(JSON.stringify(gtag.mock.calls)).not.toContain("private-brief");
    });

    it("passes undefined props when all values are undefined", () => {
      const plausible = vi.fn();
      (window as unknown as Record<string, unknown>).plausible = plausible;

      trackEvent("search", { filter: undefined });

      expect(plausible).toHaveBeenCalledWith("search", {
        url: "https://jeffreysprompts.com/search",
        props: undefined,
      });
    });
  });

  describe("trackGaEvent", () => {
    it("does not throw without GA ID", () => {
      expect(() => trackGaEvent("page_view")).not.toThrow();
    });

    it("does not throw without gtag function", () => {
      expect(() => trackGaEvent("page_view")).not.toThrow();
    });
  });

  describe("trackPageView", () => {
    it("strips queries and fragments from direct views, referrers and navigation events", () => {
      vi.stubEnv("NEXT_PUBLIC_GA_MEASUREMENT_ID", "G-TEST");
      const gtag = vi.fn();
      (window as unknown as Record<string, unknown>).gtag = gtag;
      vi.spyOn(document, "referrer", "get").mockReturnValue("https://example.com/from?q=private-brief");

      trackPageView("/de/?q=private-brief#private-brief");
      trackGaEvent("time_on_page", { page_path: "/old-path?q=private-brief", duration_ms: 200 });
      trackGaEvent("web_vitals", { value: 20 });

      const [view, timing, metric] = gtag.mock.calls.map((call) => call[2]);
      expect(view).toMatchObject({ page_path: "/de/", page_location: "https://jeffreysprompts.com/de/",
        page_referrer: "https://example.com/from" });
      expect(timing).toMatchObject({ page_path: "/old-path", page_location: "https://jeffreysprompts.com/old-path" });
      expect(metric.page_location).toBe("https://jeffreysprompts.com/search");
      expect(JSON.stringify(gtag.mock.calls)).not.toContain("private-brief");
    });
    it("does not throw without GA", () => {
      expect(() => trackPageView("/about")).not.toThrow();
    });
  });
});

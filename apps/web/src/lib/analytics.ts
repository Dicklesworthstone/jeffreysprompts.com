"use client";

export type AnalyticsEvent =
  | "prompt_view"
  | "prompt_copy"
  | "prompt_rating"
  | "prompt_publish"
  | "prompt_unpublish"
  | "search"
  | "export"
  | "skill_install"
  | "basket_add"
  | "basket_clear"
  | "filter_apply"
  | "share_link_create"
  | "share_link_copy"
  | "share_link_revoke"
  | "share_social"
  | "share_view"
  | "share_copy"
  | "share_save"
  | "share_fork";

export type AnalyticsProps = Record<string, string | number | boolean | null | undefined>;

export type GaEvent =
  | AnalyticsEvent
  | "web_vitals"
  | "page_view"
  | "scroll_depth"
  | "time_on_page"
  | "view_pricing"
  | "begin_checkout"
  | "purchase"
  | "subscription_cancel"
  | "sign_in"
  | "sign_out"
  | "sign_up"
  | "prompt_create"
  | "prompt_save"
  | "prompt_publish"
  | "pack_create"
  | "skill_create"
  | "collection_create"
  | "feature_gate_hit"
  | "swapmeet_browse"
  | "swapmeet_search"
  | "swapmeet_prompt_view"
  | "swapmeet_prompt_save"
  | "swapmeet_prompt_rate";

const SEARCH_PROPERTIES = new Set(["queryLength", "resultCount", "source", "semantic"]);

function sanitizeProps(name: GaEvent, props?: AnalyticsProps): AnalyticsProps | undefined {
  if (!props) return undefined;
  const search = name === "search" || name === "swapmeet_search";
  const entries = Object.entries(props).filter(([key, value]) =>
    value !== undefined && (!search || SEARCH_PROPERTIES.has(key))
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function pageLocation(path: string) {
  const { origin, pathname } = new URL(path, window.location.href);
  return { pathname, href: origin + pathname };
}

export function trackEvent(name: AnalyticsEvent, props?: AnalyticsProps): void {
  if (typeof window === "undefined") return;

  const plausible = (window as Window & {
    plausible?: (event: string, options: { url: string; props?: AnalyticsProps }) => void;
  }).plausible;

  if (typeof plausible === "function") {
    plausible(name, { url: pageLocation(window.location.href).href, props: sanitizeProps(name, props) });
  }
  trackGaEvent(name, props);
}

export function trackGaEvent(name: GaEvent, props?: AnalyticsProps): void {
  if (typeof window === "undefined" || !process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID) return;
  const gtag = (window as Window & { gtag?: (...args: unknown[]) => void }).gtag;
  if (typeof gtag !== "function") return;

  // GA otherwise attaches the current full URL and referrer even to custom events.
  // A time-on-page event can describe the previous route after navigation.
  const location = pageLocation(typeof props?.page_path === "string" ? props.page_path : window.location.href);
  gtag("event", name, {
    ...sanitizeProps(name, props),
    page_path: location.pathname,
    page_location: location.href,
    page_referrer: document.referrer ? pageLocation(document.referrer).href : "",
  });
}

export function trackPageView(path: string): void {
  if (typeof window === "undefined") return;
  trackGaEvent("page_view", { page_path: path, page_title: document.title });
}

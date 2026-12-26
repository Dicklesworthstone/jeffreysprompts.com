import type { NextConfig } from "next";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { withSentryConfig } from "@sentry/nextjs";
import withBundleAnalyzer from "@next/bundle-analyzer";
import createNextIntlPlugin from "next-intl/plugin";

const appDir = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(appDir, "../..");

// Bundle analyzer setup (run with ANALYZE=true)
const analyzeBundles = withBundleAnalyzer({
  enabled: process.env.ANALYZE === "true",
});

// i18n setup with next-intl
const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

// Security headers for production
const isProd = process.env.NODE_ENV === "production";
const plausibleSrc = process.env.NEXT_PUBLIC_PLAUSIBLE_SRC ?? "https://plausible.io/js/script.js";
const plausibleOrigin = (() => {
  try {
    return new URL(plausibleSrc).origin;
  } catch {
    return "https://plausible.io";
  }
})();

const contentSecurityPolicy = [
  "default-src 'self'",
  [
    "script-src 'self'",
    "'unsafe-inline'",
    !isProd ? "'unsafe-eval'" : "",
    plausibleOrigin,
    "https://www.googletagmanager.com",
    "https://www.google-analytics.com",
    "https://js.stripe.com",
  ]
    .filter(Boolean)
    .join(" "),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https: blob:",
  "font-src 'self' data:",
  [
    "connect-src 'self'",
    plausibleOrigin,
    "https://www.google-analytics.com",
    "https://api.stripe.com",
    "https://*.supabase.co",
    "https://*.sentry.io",
    "https://*.ingest.sentry.io",
  ].join(" "),
  "frame-src 'self' https://js.stripe.com https://hooks.stripe.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "upgrade-insecure-requests",
  "block-all-mixed-content",
].join("; ");

const securityHeaders = [
  {
    key: "X-DNS-Prefetch-Control",
    value: "on",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "X-Frame-Options",
    value: "SAMEORIGIN",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
  {
    key: "Content-Security-Policy",
    value: contentSecurityPolicy,
  },
];

// Pin API responses to the revision published by prebuild, including across cold starts.
// A clean dev checkout can still serve the typed catalog before generating assets.
const manifestPath = resolve(appDir, "public/registry.manifest.json");
const buildManifest = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, "utf8"))
  : null;

// Adding the Redis settings and deploying again brings everything that needs storage back.
const noStorage =
  isProd && !(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);

const nextConfig: NextConfig = {
  env: {
    JFP_NO_STORAGE: noStorage ? "1" : "",
    JFP_REGISTRY_VERSION: buildManifest?.version ?? process.env.JFP_REGISTRY_VERSION ?? "1.0.0",
    JFP_REGISTRY_GENERATED_AT: buildManifest?.generatedAt ?? new Date().toISOString(),
  },
  // Transpile workspace packages
  transpilePackages: ["@jeffreysprompts/core"],
  // Optimize for production
  poweredByHeader: false,
  // Strict mode for better debugging
  reactStrictMode: true,
  // Keep Turbopack and tracing rooted at the same absolute monorepo directory.
  // Next 16 production builds fail on Vercel when these diverge.
  outputFileTracingRoot: workspaceRoot,
  turbopack: {
    root: workspaceRoot,
  },
  // Configure webpack to ignore optional dependencies if missing
  webpack: (config) => {
    try {
      require.resolve("@xenova/transformers");
    } catch {
      config.resolve.alias["@xenova/transformers"] = false;
    }
    return config;
  },
  // Search engines listed the whole site a second time under its Vercel address.
  async redirects() {
    return [
      {
        source: "/:path((?!api/|_next/).*)",
        has: [{ type: "host", value: "jeffreyspromptscom.vercel.app" }],
        destination: "https://jeffreysprompts.com/:path",
        permanent: true,
      },
      // The full list of prompts is part of the home page.
      { source: "/prompts", destination: "/#prompts-section", permanent: false },
      // Nothing grants the Premium months that the referral pages promise.
      { source: "/referrals", destination: "/pricing", permanent: false },
      { source: "/r/:code", destination: "/", permanent: false },
      ...(noStorage
        ? [
            { source: "/roadmap/:path*", destination: "/contact", permanent: false },
            { source: "/status/:path*", destination: "/contact", permanent: false },
            { source: "/settings/tickets", destination: "/contact", permanent: false },
            { source: "/settings/shared", destination: "/settings", permanent: false },
          ]
        : []),
      // These addresses only ever showed the English page (see src/i18n/routing.ts).
      { source: "/:locale(es|fr|de|ja|zh)", destination: "/", permanent: false },
      { source: "/:locale(es|fr|de|ja|zh)/:path*", destination: "/:path*", permanent: false },
    ];
  },
  // Security headers
  async headers() {
    return [
      {
        // Apply to all routes
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

// Wrap with Sentry for error tracking and source maps
// Also wrap with bundle analyzer (enabled via ANALYZE=true) and i18n
export default withSentryConfig(analyzeBundles(withNextIntl(nextConfig)), {
  // Sentry organization and project (from env vars)
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  widenClientFileUpload: true,

  // Route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers
  tunnelRoute: "/monitoring",

  // Source maps configuration
  sourcemaps: {
    deleteSourcemapsAfterUpload: true,
  },

  // Webpack-specific Sentry configurations
  webpack: {
    // Automatically annotate React components for breadcrumbs and session replay
    reactComponentAnnotation: {
      enabled: true,
    },
    // Tree-shake Sentry logger statements to reduce bundle size
    treeshake: {
      removeDebugLogging: true,
    },
    // Automatic instrumentation of Vercel Cron Monitors
    automaticVercelMonitors: true,
  },
});

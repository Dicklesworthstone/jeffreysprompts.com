/**
 * next-intl Routing Configuration
 *
 * Defines the routing behavior for internationalization.
 */

import { defineRouting } from "next-intl/routing";
import { locales, defaultLocale } from "./config";

export const routing = defineRouting({
  // All supported locales
  locales,

  // Default locale when no locale is detected
  defaultLocale,

  // Don't show prefix for default locale (en)
  // This keeps English URLs clean (/ instead of /en/)
  localePrefix: "as-needed",

  // The site is only written in English so far: messages/*.json are copies of en.json and no
  // page reads them. Until there is a translation, don't send anyone to another language or
  // offer one to search engines. next.config.ts sends the old addresses back here.
  localeDetection: false,
  alternateLinks: false,
});

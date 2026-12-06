"use client";

import Link from "next/link";
import { useLocale } from "next-intl";
import { defaultLocale, localizeHref, type Locale } from "@/i18n/config";

const labels: Record<Locale, string> = {
  en: "View restriction details",
  es: "Ver detalles de la restricción",
  fr: "Voir les détails de la restriction",
  de: "Details zur Einschränkung anzeigen",
  ja: "制限の詳細を見る",
  zh: "查看限制详情",
};

/** Render only beside an actual moderation denial, without fetching status. */
export function RestrictionDetailsLink() {
  const locale = useLocale();
  return (
    <Link
      href={localizeHref(locale, "/suspended")}
      className="inline-flex rounded-sm font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {labels[locale as Locale] ?? labels[defaultLocale]}
    </Link>
  );
}

import type { Metadata } from "next";
import { bundles, getBundle } from "@jeffreysprompts/core/prompts/bundles";
import { BundleDetails } from "@/components/BundleDetails";

export function generateStaticParams() {
  return bundles.map((bundle) => ({
    id: bundle.id,
  }));
}

// ============================================================================
// Metadata
// ============================================================================

interface PageProps {
  params: Promise<{ locale: string; id: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { id } = await params;
  const bundle = getBundle(id);

  if (!bundle) {
    return {
      title: "Prompt Bundle | JeffreysPrompts",
      robots: { index: false, follow: true },
    };
  }

  return {
    title: `${bundle.title} | JeffreysPrompts`,
    description: bundle.description,
    openGraph: {
      title: bundle.title,
      description: bundle.description,
      url: `https://jeffreysprompts.com/bundles/${bundle.id}`,
      type: "article",
    },
    twitter: {
      card: "summary_large_image",
      title: bundle.title,
      description: bundle.description,
    },
  };
}

export default async function BundleDetailPage({ params }: PageProps) {
  const { locale, id } = await params;
  const bundle = getBundle(id);
  return <BundleDetails initialBundle={bundle} bundleId={id} locale={locale} />;
}

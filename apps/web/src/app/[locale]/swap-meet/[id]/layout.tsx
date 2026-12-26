import type { Metadata } from "next";
import type { ReactNode } from "react";
import { getCommunityPrompt } from "@/lib/swap-meet/data";

interface LayoutProps {
  children: ReactNode;
  params: Promise<{ id: string }>;
}

// The page itself runs in the browser, where it cannot set its title.
export async function generateMetadata({ params }: LayoutProps): Promise<Metadata> {
  const prompt = getCommunityPrompt((await params).id);
  if (!prompt) return { title: "Prompt", robots: { index: false, follow: true } };
  return { title: prompt.title, description: prompt.description.slice(0, 160) };
}

export default function CommunityPromptLayout({ children }: LayoutProps) {
  return children;
}

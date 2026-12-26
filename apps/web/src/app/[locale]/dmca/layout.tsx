import type { Metadata } from "next";
import type { ReactNode } from "react";

// The page itself runs in the browser, where it cannot set its title.
export const metadata: Metadata = {
  title: "DMCA Notice",
  description: "Report material on Jeffrey's Prompts that infringes your copyright.",
};

export default function DmcaLayout({ children }: { children: ReactNode }) {
  return children;
}

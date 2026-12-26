import type { Metadata } from "next";
import type { ReactNode } from "react";

// A share link is for the people it was sent to, not for search results.
export const metadata: Metadata = {
  title: "Shared link",
  robots: { index: false, follow: true },
};

export default function ShareLayout({ children }: { children: ReactNode }) {
  return children;
}

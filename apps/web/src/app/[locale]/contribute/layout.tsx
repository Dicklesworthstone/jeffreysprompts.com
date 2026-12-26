import type { Metadata } from "next";
import type { ReactNode } from "react";

// The page itself runs in the browser, where it cannot set its title.
export const metadata: Metadata = {
  title: "Contribute a Prompt",
  description: "Write a reusable prompt template, try it with your own values, keep it on your device or send it in.",
};

export default function ContributeLayout({ children }: { children: ReactNode }) {
  return children;
}

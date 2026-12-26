import type { Metadata } from "next";
import type { ReactNode } from "react";

// The page itself runs in the browser, where it cannot set its title.
export const metadata: Metadata = {
  title: { default: "Swap Meet", template: "%s | Jeffrey's Prompts" },
  description: "Sample prompts for AI coding agents to copy, rate and build on, and a place to send in your own.",
};

export default function SwapMeetLayout({ children }: { children: ReactNode }) {
  return children;
}

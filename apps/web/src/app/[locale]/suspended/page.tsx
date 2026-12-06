import type { Metadata } from "next";
import { VisitorStatus } from "@/components/moderation/visitor-status";

export const metadata: Metadata = {
  title: "Community Status | JeffreysPrompts",
  description: "Check your community contribution status and request a moderation review.",
  robots: { index: false, follow: false },
};

// Status comes from the signed visitor cookie through the private status API.
// Query parameters cannot supply another visitor's identity or moderation state.
export default function SuspendedPage() {
  return <VisitorStatus />;
}

import type { Metadata } from "next";
import { UserModeration } from "@/components/admin/user-moderation";

export const metadata: Metadata = {
  title: "Moderate Visitor | Admin",
  description: "Review, apply, and reverse community moderation decisions.",
};

export default async function ModerateUserPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <UserModeration key={id} userId={id} />;
}

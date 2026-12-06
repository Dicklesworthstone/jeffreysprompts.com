import type { Metadata } from "next";
import { UserModeration } from "@/components/admin/user-moderation";

export const metadata: Metadata = {
  title: "Visitor Moderation | Admin",
  description: "Inspect community visitor identities and manage moderation decisions.",
};

export default function AdminUsersPage() {
  return <UserModeration />;
}

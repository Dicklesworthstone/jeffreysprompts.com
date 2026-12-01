import type { Metadata } from "next";
import FeaturedContentManager from "./FeaturedContentManager";

export const metadata: Metadata = {
  title: "Featured Content | Admin",
  description: "Manage staff picks and featured content.",
};

export default function AdminFeaturedPage() {
  return <FeaturedContentManager />;
}

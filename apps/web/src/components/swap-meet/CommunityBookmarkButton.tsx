"use client";

import { BookmarkCheck, BookmarkPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { setCommunityBookmark, useCommunityBookmarks } from "@/hooks/use-community-bookmarks";

export function CommunityBookmarkButton({ id, compact = false }: { id: string; compact?: boolean }) {
  const saved = useCommunityBookmarks().has(id);
  const { error } = useToast();
  const label = saved ? "Remove from saved prompts" : "Save on this device";
  const Icon = saved ? BookmarkCheck : BookmarkPlus;
  return (
    <Button
      size={compact ? "sm" : "lg"}
      variant={compact ? "ghost" : "outline"}
      className={compact ? "h-8 w-8 p-0" : undefined}
      aria-label={label}
      title={label}
      aria-pressed={saved}
      onClick={(event) => {
        event.stopPropagation();
        try {
          setCommunityBookmark(id, !saved);
        } catch {
          error("Could not update saved prompts", "Check that browser storage is available and try again.");
        }
      }}
    >
      <Icon className={compact ? "h-4 w-4" : "mr-2 h-5 w-5"} />
      {!compact && (saved ? "Saved on this device" : label)}
    </Button>
  );
}

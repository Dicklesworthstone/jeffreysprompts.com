/** Shared by the React app and the standalone offline reader. */
export const COMMUNITY_BOOKMARK_PREFIX = "jfp:swap-meet:bookmark:";
export const COMMUNITY_BOOKMARK_CHANGE_EVENT = "jfp:community-bookmarks-changed";

export function readCommunityBookmarks(storage: Pick<Storage, "length" | "key" | "getItem">) {
  const ids = new Set<string>();
  let unreadableCount = 0;
  let storageUnavailable = false;
  try {
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => !!key?.startsWith(COMMUNITY_BOOKMARK_PREFIX));
    for (const key of keys) {
      const value = storage.getItem(key);
      if (value === null) continue;
      const id = key.slice(COMMUNITY_BOOKMARK_PREFIX.length);
      if (id && value === "1") ids.add(id);
      else unreadableCount++;
    }
  } catch {
    storageUnavailable = true;
  }
  // A missing catalog entry is still a bookmark. Never prune or rewrite it.
  return { ids, unreadableCount, storageUnavailable };
}

export function writeCommunityBookmark(
  storage: Pick<Storage, "setItem" | "removeItem">, id: string, saved: boolean,
) {
  if (!id) throw new Error("A community prompt ID is required.");
  if (saved) storage.setItem(COMMUNITY_BOOKMARK_PREFIX + id, "1");
  else storage.removeItem(COMMUNITY_BOOKMARK_PREFIX + id);
}

"use client";

import { useSyncExternalStore } from "react";
import {
  COMMUNITY_BOOKMARK_PREFIX, COMMUNITY_BOOKMARK_CHANGE_EVENT,
  readCommunityBookmarks, writeCommunityBookmark,
} from "@/lib/swap-meet/bookmarks";

const empty: ReadonlySet<string> = new Set();
let savedIds = empty;
const listeners = new Set<() => void>();

function refresh() {
  let ids: ReadonlySet<string>;
  try {
    const result = readCommunityBookmarks(window.localStorage);
    if (result.storageUnavailable) return;
    ids = result.ids;
  } catch {
    return;
  }
  if (savedIds.size === ids.size && [...ids].every((id) => savedIds.has(id))) return;
  savedIds = ids;
  listeners.forEach((listener) => listener());
}

function storageChanged(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(COMMUNITY_BOOKMARK_PREFIX)) refresh();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", storageChanged);
    window.addEventListener(COMMUNITY_BOOKMARK_CHANGE_EVENT, refresh);
    window.addEventListener("focus", refresh);
    refresh();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener(COMMUNITY_BOOKMARK_CHANGE_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    }
  };
}

export function useCommunityBookmarks() {
  return useSyncExternalStore(subscribe, () => savedIds, () => empty);
}

// One key per prompt keeps simultaneous saves of different prompts independent.
export function setCommunityBookmark(id: string, saved: boolean) {
  writeCommunityBookmark(window.localStorage, id, saved);
  window.dispatchEvent(new Event(COMMUNITY_BOOKMARK_CHANGE_EVENT));
}

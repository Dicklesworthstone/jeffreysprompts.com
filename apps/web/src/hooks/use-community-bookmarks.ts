"use client";

import { useSyncExternalStore } from "react";

const prefix = "jfp:swap-meet:bookmark:";
const empty: ReadonlySet<string> = new Set();
let savedIds = empty;
const listeners = new Set<() => void>();

function refresh() {
  const ids = new Set<string>();
  try {
    const storage = window.localStorage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix) && storage.getItem(key) === "1") {
        ids.add(key.slice(prefix.length));
      }
    }
  } catch {
    return;
  }
  if (savedIds.size === ids.size && [...ids].every((id) => savedIds.has(id))) return;
  savedIds = ids;
  listeners.forEach((listener) => listener());
}

function storageChanged(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(prefix)) refresh();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", storageChanged);
    refresh();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", storageChanged);
  };
}

export function useCommunityBookmarks() {
  return useSyncExternalStore(subscribe, () => savedIds, () => empty);
}

// One key per prompt keeps simultaneous saves of different prompts independent.
export function setCommunityBookmark(id: string, saved: boolean) {
  if (saved) window.localStorage.setItem(prefix + id, "1");
  else window.localStorage.removeItem(prefix + id);
  refresh();
}

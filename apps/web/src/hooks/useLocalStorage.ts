"use client";

/**
 * useLocalStorage - Generic localStorage persistence hook
 *
 * WHEN TO USE THIS HOOK:
 * - Simple boolean flags (e.g., "user dismissed welcome banner")
 * - One-off primitive values that don't need global state
 * - Values that aren't shared between components
 *
 * WHEN TO USE TANSTACK STORE INSTEAD:
 * - Complex state objects (reading positions, user preferences)
 * - State shared across multiple components
 * - State that needs actions/reducers pattern
 *
 * EXISTING STORES (use these instead of this hook):
 * - readingStore: Document reading positions (@/stores/readingStore)
 *
 * @see @/hooks/useReadingPosition for the TanStack Store-based pattern
 */

import {
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type MutableRefObject,
} from "react";

/**
 * Hook for persisting state to localStorage with SSR safety.
 * Includes debounced writes for performance.
 *
 * @param key - localStorage key
 * @param initialValue - Default value if nothing in storage
 * @param options - Configuration options
 */
export function useLocalStorage<T>(
  key: string,
  initialValue: T,
  options: { debounceMs?: number; syncTabs?: boolean } = {}
): [T, (value: T | ((prev: T) => T)) => void, () => void] {
  const { debounceMs = 300, syncTabs = true } = options;
  const pendingWrite = useRef<{
    key: string;
    timer: ReturnType<typeof setTimeout>;
    write: () => void;
  } | null>(null);
  const initialValueRef = useRef<T>(initialValue);
  const latestValueRef: MutableRefObject<T> = useRef<T>(initialValue);
  const latestKeyRef = useRef<string>(key);
  const hasLatestValueRef = useRef(false);
  const listenersRef = useRef(new Set<() => void>());

  const finishPending = useCallback((pendingKey: string, persist: boolean) => {
    const pending = pendingWrite.current;
    if (!pending || pending.key !== pendingKey) return;
    clearTimeout(pending.timer);
    pendingWrite.current = null;
    if (persist) pending.write();
  }, []);

  useEffect(() => {
    // The next render may already have read another prompt's snapshot. Flush
    // the key and serialized value captured by the setter that scheduled it.
    const flush = () => finishPending(key, true);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [key, finishPending]);

  const notifyListeners = useCallback(() => {
    listenersRef.current.forEach((listener) => listener());
  }, []);

  const readValue = useCallback((): T => {
    if (hasLatestValueRef.current && latestKeyRef.current === key) {
      return latestValueRef.current;
    }
    if (typeof window === "undefined") return initialValueRef.current;
    try {
      const item = window.localStorage.getItem(key);
      if (item === null) {
        latestValueRef.current = initialValueRef.current;
        latestKeyRef.current = key;
        hasLatestValueRef.current = true;
        return latestValueRef.current;
      }
      const parsed = JSON.parse(item) as T;
      latestValueRef.current = parsed;
      latestKeyRef.current = key;
      hasLatestValueRef.current = true;
      return parsed;
    } catch (error) {
      console.warn(`Error reading localStorage key "${key}":`, error);
      latestValueRef.current = initialValueRef.current;
      latestKeyRef.current = key;
      hasLatestValueRef.current = true;
      return initialValueRef.current;
    }
  }, [key]);

  const subscribe = useCallback(
    (listener: () => void) => {
      listenersRef.current.add(listener);
      if (typeof window === "undefined" || !syncTabs) {
        return () => listenersRef.current.delete(listener);
      }
      const handleStorage = (event: StorageEvent) => {
        if (pendingWrite.current?.key === key) return; // The pending edit will be persisted next.
        if (event.key === key) {
          if (event.newValue === null) {
            latestValueRef.current = initialValueRef.current;
          } else {
            try {
              latestValueRef.current = JSON.parse(event.newValue) as T;
            } catch (error) {
              console.warn(`Error reading localStorage key "${key}":`, error);
              latestValueRef.current = initialValueRef.current;
            }
          }
          latestKeyRef.current = key;
          hasLatestValueRef.current = true;
          listener();
        }
      };
      window.addEventListener("storage", handleStorage);
      return () => {
        listenersRef.current.delete(listener);
        window.removeEventListener("storage", handleStorage);
      };
    },
    [key, syncTabs]
  );

  const storedValue = useSyncExternalStore(
    subscribe,
    readValue,
    () => initialValueRef.current
  );

  // Setter with debounced persistence
  const setValue = useCallback(
    (value: T | ((prev: T) => T)) => {
      // Use typeof check instead of instanceof - safer across iframe boundaries
      const valueToStore =
        typeof value === "function" ? (value as (prev: T) => T)(readValue()) : value;
      let serializedValue: string | null = null;
      let shouldRemove = false;
      try {
        if (typeof valueToStore === "undefined") {
          shouldRemove = true;
        } else {
          const nextSerialized = JSON.stringify(valueToStore) as string | undefined;
          if (typeof nextSerialized === "string") {
            serializedValue = nextSerialized;
          } else {
            shouldRemove = true;
          }
        }
      } catch (error) {
        console.warn(`Error setting localStorage key "${key}":`, error);
      }
      latestValueRef.current = valueToStore;
      latestKeyRef.current = key;
      hasLatestValueRef.current = true;

      const previous = pendingWrite.current;
      if (previous) finishPending(previous.key, previous.key !== key);

      const write = () => {
        try {
          if (shouldRemove) {
            window.localStorage.removeItem(key);
          } else if (serializedValue !== null) {
            window.localStorage.setItem(key, serializedValue);
          }
        } catch (error) {
          console.warn(`Error setting localStorage key "${key}":`, error);
        }
      };
      const timer = setTimeout(() => finishPending(key, true), debounceMs);
      pendingWrite.current = { key, timer, write };

      notifyListeners();
    },
    [key, debounceMs, readValue, notifyListeners, finishPending]
  );

  // Remove from storage
  const removeValue = useCallback(() => {
    finishPending(key, false);
    try {
      window.localStorage.removeItem(key);
      latestValueRef.current = initialValueRef.current;
      latestKeyRef.current = key;
      hasLatestValueRef.current = true;
      notifyListeners();
    } catch (error) {
      console.warn(`Error removing localStorage key "${key}":`, error);
    }
  }, [key, notifyListeners, finishPending]);

  return [storedValue, setValue, removeValue];
}

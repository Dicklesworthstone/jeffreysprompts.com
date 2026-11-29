"use client";

import { useEffect, useState } from "react";

interface ServiceWorkerState {
  isSupported: boolean;
  isRegistered: boolean;
  isOffline: boolean;
  hasUpdate: boolean;
  registration: ServiceWorkerRegistration | null;
  error: Error | null;
}

/**
 * Hook to register and manage the service worker for PWA functionality.
 * Handles registration, updates, and offline state detection.
 */
export function useServiceWorker(): ServiceWorkerState {
  const [state, setState] = useState<ServiceWorkerState>({
    isSupported: false,
    isRegistered: false,
    isOffline: false,
    hasUpdate: false,
    registration: null,
    error: null,
  });

  useEffect(() => {
    const serviceWorker = navigator.serviceWorker;
    const isSupported = !!serviceWorker?.register;
    let disposed = false;
    setState((prev) => ({ ...prev, isSupported, isOffline: !navigator.onLine }));

    // Track cleanup functions for event listeners
    let updateFoundHandler: (() => void) | null = null;
    let stateChangeHandler: (() => void) | null = null;
    let currentRegistration: ServiceWorkerRegistration | null = null;
    let installingWorker: ServiceWorker | null = null;

    // Register service worker
    const registerSW = async () => {
      try {
        const registration = await serviceWorker.register("/service-worker.js", {
          scope: "/",
          updateViaCache: "none",
        });

        if (disposed) return;
        currentRegistration = registration;

        // Check if there's already a waiting worker
        if (registration.waiting) {
          setState((prev) => ({ ...prev, hasUpdate: true }));
        }

        setState((prev) => ({
          ...prev,
          isRegistered: true,
          registration,
        }));

        // Listen for new service worker installations
        updateFoundHandler = () => {
          const newWorker = registration.installing;
          if (newWorker) {
            // Clean up previous handler to prevent memory leak
            if (installingWorker && stateChangeHandler) {
              installingWorker.removeEventListener("statechange", stateChangeHandler);
            }
            installingWorker = newWorker;
            stateChangeHandler = () => {
              if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
                setState((prev) => ({ ...prev, hasUpdate: true }));
              }
            };
            newWorker.addEventListener("statechange", stateChangeHandler);
          }
        };
        registration.addEventListener("updatefound", updateFoundHandler);
        // An installation can start before register() resolves.
        if (registration.installing) updateFoundHandler();
      } catch (error) {
        if (disposed) return;
        console.error("[SW] Service Worker registration failed:", error);
        setState((prev) => ({
          ...prev,
          error: error as Error,
        }));
      }
    };

    if (isSupported) void registerSW();

    // Track online/offline state
    const handleOnline = () => setState((prev) => ({ ...prev, isOffline: false }));
    const handleOffline = () => setState((prev) => ({ ...prev, isOffline: true }));

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      disposed = true;
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      // Clean up service worker event listeners to prevent memory leaks
      if (currentRegistration && updateFoundHandler) {
        currentRegistration.removeEventListener("updatefound", updateFoundHandler);
      }
      if (installingWorker && stateChangeHandler) {
        installingWorker.removeEventListener("statechange", stateChangeHandler);
      }
    };
  }, []);

  return state;
}

/**
 * Trigger a service worker update check
 */
export async function checkForUpdates(): Promise<void> {
  if (navigator.serviceWorker) {
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration) {
      await registration.update();
    }
  }
}

/**
 * Skip waiting and activate the new service worker immediately
 */
export async function skipWaitingAndReload(): Promise<void> {
  const serviceWorker = navigator.serviceWorker;
  if (!serviceWorker) return;
  const registration = await serviceWorker.getRegistration();
  if (!registration?.waiting) return;

  // Reloading immediately after postMessage races worker activation and can
  // load the old app again. Wait until the new worker actually takes control.
  const reload = () => window.location.reload();
  serviceWorker.addEventListener("controllerchange", reload, { once: true });
  try {
    registration.waiting.postMessage("skipWaiting");
  } catch (error) {
    serviceWorker.removeEventListener("controllerchange", reload);
    throw error;
  }
}

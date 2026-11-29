/**
 * Tests for useServiceWorker hook — service worker registration and state
 */
import { renderHook, act, waitFor } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { useServiceWorker, checkForUpdates, skipWaitingAndReload } from "./useServiceWorker";

describe("useServiceWorker", () => {
  const originalSW = navigator.serviceWorker;

  afterEach(() => {
    Object.defineProperty(navigator, "serviceWorker", {
      value: originalSW,
      configurable: true,
    });
  });

  it("returns initial state before registration completes", () => {
    // Mock a register that never resolves so we can check initial state
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: vi.fn().mockImplementation(() => new Promise(() => {})) },
      configurable: true,
    });
    const { result } = renderHook(() => useServiceWorker());
    expect(result.current.isRegistered).toBe(false);
    expect(result.current.hasUpdate).toBe(false);
    expect(result.current.registration).toBeNull();
  });

  it("registers service worker when supported", async () => {
    const mockRegistration = {
      waiting: null,
      installing: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const mockRegister = vi.fn().mockResolvedValue(mockRegistration);

    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: mockRegister, controller: null },
      configurable: true,
    });

    const { result } = renderHook(() => useServiceWorker());

    await waitFor(() => {
      expect(result.current.isRegistered).toBe(true);
    });
    expect(result.current.isSupported).toBe(true);
    expect(mockRegister).toHaveBeenCalledWith("/service-worker.js", { scope: "/", updateViaCache: "none" });
  });

  it("detects waiting worker as update", async () => {
    const mockRegistration = {
      waiting: { postMessage: vi.fn() },
      installing: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const mockRegister = vi.fn().mockResolvedValue(mockRegistration);

    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: mockRegister, controller: null },
      configurable: true,
    });

    const { result } = renderHook(() => useServiceWorker());

    await waitFor(() => {
      expect(result.current.hasUpdate).toBe(true);
    });
  });

  it("handles registration error", async () => {
    const mockRegister = vi.fn().mockRejectedValue(new Error("Registration failed"));

    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: mockRegister },
      configurable: true,
    });

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { result } = renderHook(() => useServiceWorker());

    await waitFor(() => {
      expect(result.current.error).toBeInstanceOf(Error);
    });
    expect(result.current.error!.message).toBe("Registration failed");
    consoleSpy.mockRestore();
  });

  it("tracks online/offline state", async () => {
    const mockRegistration = {
      waiting: null,
      installing: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: vi.fn().mockResolvedValue(mockRegistration) },
      configurable: true,
    });

    const { result } = renderHook(() => useServiceWorker());

    await waitFor(() => expect(result.current.isRegistered).toBe(true));

    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(result.current.isOffline).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current.isOffline).toBe(false);
  });

  it("tracks connectivity when service workers are unsupported", () => {
    Object.defineProperty(navigator, "serviceWorker", { value: undefined, configurable: true });
    const { result } = renderHook(() => useServiceWorker());
    expect(result.current.isSupported).toBe(false);
    act(() => window.dispatchEvent(new Event("offline")));
    expect(result.current.isOffline).toBe(true);
    act(() => window.dispatchEvent(new Event("online")));
    expect(result.current.isOffline).toBe(false);
  });

  it("does not attach listeners after an outstanding registration resolves on an unmounted hook", async () => {
    let finishRegistration!: (registration: unknown) => void;
    const registration = { waiting: null, installing: null, addEventListener: vi.fn() };
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: () => new Promise((resolve) => { finishRegistration = resolve; }) },
      configurable: true,
    });
    const { unmount } = renderHook(() => useServiceWorker());
    unmount();
    await act(async () => finishRegistration(registration));
    expect(registration.addEventListener).not.toHaveBeenCalled();
  });

  it("observes a worker already installing when registration resolves", async () => {
    const installing = new EventTarget() as EventTarget & { state: string };
    installing.state = "installing";
    const registration = Object.assign(new EventTarget(), { waiting: null, installing });
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: async () => registration, controller: {} },
      configurable: true,
    });
    const { result, unmount } = renderHook(() => useServiceWorker());
    await waitFor(() => expect(result.current.isRegistered).toBe(true));
    act(() => {
      installing.state = "installed";
      installing.dispatchEvent(new Event("statechange"));
    });
    expect(result.current.hasUpdate).toBe(true);
    const removeListener = vi.spyOn(installing, "removeEventListener");
    unmount();
    expect(removeListener).toHaveBeenCalledWith("statechange", expect.any(Function));
  });
});

describe("checkForUpdates", () => {
  it("calls registration.update() when available", async () => {
    const mockUpdate = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: vi.fn().mockResolvedValue({ update: mockUpdate }),
      },
      configurable: true,
    });

    await checkForUpdates();
    expect(mockUpdate).toHaveBeenCalled();
  });
});

describe("skipWaitingAndReload", () => {
  const originalLocation = window.location;
  const originalSW = navigator.serviceWorker;

  afterEach(() => {
    Object.defineProperty(window, "location", { value: originalLocation, configurable: true, writable: true });
    Object.defineProperty(navigator, "serviceWorker", { value: originalSW, configurable: true });
  });

  it("reloads once after the waiting worker takes control, never before", async () => {
    const mockPostMessage = vi.fn();
    const mockReload = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, reload: mockReload },
      configurable: true,
      writable: true,
    });
    const serviceWorker = Object.assign(new EventTarget(), {
      getRegistration: async () => ({ waiting: { postMessage: mockPostMessage } }),
    });
    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorker,
      configurable: true,
    });

    await skipWaitingAndReload();
    expect(mockPostMessage).toHaveBeenCalledWith("skipWaiting");
    expect(mockReload).not.toHaveBeenCalled();
    serviceWorker.dispatchEvent(new Event("controllerchange"));
    expect(mockReload).toHaveBeenCalledTimes(1);
    serviceWorker.dispatchEvent(new Event("controllerchange"));
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("removes the controller listener if activation cannot be requested", async () => {
    const serviceWorker = Object.assign(new EventTarget(), {
      getRegistration: async () => ({ waiting: { postMessage: () => { throw new Error("Worker stopped"); } } }),
    });
    const removeListener = vi.spyOn(serviceWorker, "removeEventListener");
    Object.defineProperty(navigator, "serviceWorker", { value: serviceWorker, configurable: true });
    await expect(skipWaitingAndReload()).rejects.toThrow("Worker stopped");
    expect(removeListener).toHaveBeenCalledWith("controllerchange", expect.any(Function));
  });
});

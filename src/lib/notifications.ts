"use client";

import { getPort } from "./backend/composition/container";
import type { ShowNotificationInput } from "./backend/ports/notification";
import { useUI } from "./store";

export type NotificationPermissionState =
  | "granted"
  | "denied"
  | "default"
  | "unsupported";

/**
 * Request notification permission from the user.
 * Should be called on user interaction (e.g. when enabling the setting).
 * @returns true if permission is granted
 */
export async function requestNotificationPermission(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  return getPort("notification").requestPermission();
}

/**
 * Read the cached permission state without hitting the OS.
 * Call `refreshNotificationPermission()` first if the value may be stale.
 */
export function getNotificationPermission(): NotificationPermissionState {
  if (typeof window === "undefined") return "unsupported";
  return getPort("notification").getPermission();
}

/**
 * Re-read the permission state from the OS (Tauri) or the browser and update
 * the cache. Safe to call on mount.
 */
export async function refreshNotificationPermission(): Promise<NotificationPermissionState> {
  if (typeof window === "undefined") return "unsupported";
  return getPort("notification").refreshPermission();
}

/** Show an OS notification. By default, only alert while the window is hidden. */
export function showNotification(
  title: string,
  options: Omit<ShowNotificationInput, "title" | "sound">
): void {
  if (typeof window === "undefined") return;
  getPort("notification").show({ title, ...options, sound: useUI.getState().notificationSettings.sound });
}

/** Initialize notification permission state on app load. */
export function initNotifications(): void {
  void refreshNotificationPermission();
}

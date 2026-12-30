import * as notification from "@tauri-apps/plugin-notification";
import type {
  NotificationPort,
  ShowNotificationInput,
} from "../ports/notification";
import type { NotificationPermissionState } from "../../notifications";
import { desktopInvoke } from "./invoke";
import { desktopWindowPort } from "./window";

let cached: NotificationPermissionState = "default";
let lastClickHandler: (() => void) | null = null;
let actionListenerAttached = false;

// In plugin 2.2.3 the Windows init script starts each webview with a denied
// Notification.permission cache. Ask the native plugin even after a restart.
async function readPermission(): Promise<NotificationPermissionState> {
  const granted = await desktopInvoke<boolean | null>("plugin:notification|is_permission_granted");
  return granted === true ? "granted" : granted === false ? "denied" : "default";
}

async function attachActionListener() {
  if (actionListenerAttached) return;
  actionListenerAttached = true;
  try {
    await notification.onAction(() => lastClickHandler?.());
  } catch (err) {
    console.warn("Notification action listener unavailable:", err);
  }
}

async function isWindowObscured(): Promise<boolean> {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return true;
  }
  try {
    const [visible, minimized] = await Promise.all([
      desktopWindowPort.isVisible(),
      desktopWindowPort.isMinimized(),
    ]);
    return !visible || minimized;
  } catch (err) {
    console.warn("Window visibility check failed:", err);
    return false;
  }
}

export const desktopNotificationPort = {
  requestPermission: async () => {
    try {
      cached = await readPermission();
      if (cached === "granted") return true;
      const permission = await notification.requestPermission();
      cached = permission;
      return cached === "granted";
    } catch (err) {
      console.warn("Notification permission request failed:", err);
      cached = "unsupported";
      return false;
    }
  },
  getPermission: () => cached,
  refreshPermission: async () => {
    try {
      cached = await readPermission();
    } catch (err) {
      console.warn("Notification permission check failed:", err);
      cached = "unsupported";
    }
    return cached;
  },
  show: (input: ShowNotificationInput) => {
    void (async () => {
      if (!input.notifyWhenVisible && !(await isWindowObscured())) return;
      try {
        cached = await readPermission();
        if (cached !== "granted") return;
        lastClickHandler = input.onClick ?? null;
        if (input.onClick) void attachActionListener();
        await desktopInvoke("plugin:notification|notify", {
          options: { title: input.title, body: input.body },
        });
      } catch (err) {
        console.warn("Failed to show notification:", err);
      }
    })();
  },
} satisfies NotificationPort;

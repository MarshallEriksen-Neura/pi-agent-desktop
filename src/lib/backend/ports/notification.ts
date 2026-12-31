import type { NotificationPermissionState } from "../../notifications";

export interface ShowNotificationInput {
  title: string;
  body: string;
  sound: boolean;
  /** Task completions also alert while the main window is visible. */
  notifyWhenVisible?: boolean;
  onClick?: () => void;
}

export interface NotificationPort {
  requestPermission(): Promise<boolean>;
  getPermission(): NotificationPermissionState;
  refreshPermission(): Promise<NotificationPermissionState>;
  show(input: ShowNotificationInput): void;
}

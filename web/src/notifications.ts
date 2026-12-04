import { messages } from "./i18n";

export function notificationPermission(): NotificationPermission | "unsupported" {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

export function notifyStreamDisconnected(device: string): void {
  if (notificationPermission() !== "granted") return;
  try {
    new Notification(messages.streamDisconnected, {
      body: messages.streamDisconnectedBody(device),
      icon: "/logo.svg",
    });
  } catch (error) {
    console.warn(messages.notificationFailed, error);
  }
}

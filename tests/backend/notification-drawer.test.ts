import assert from "node:assert/strict";
import test from "node:test";
import { useExtUi } from "../../src/lib/pi/ext-ui";

test("warnings and errors stay in notification history after dismissal or expiry", async () => {
  const store = useExtUi.getState();
  try {
    const warningMessage = 'mcp.json: Skipped "monid" (auth.provider must be a provider name).\nIgnored settings: lifecycle, toolPrefix, disabled, directTools.';
    store.pushToast("Ready");
    store.pushToast(warningMessage, "warning", 10, "pi");
    store.setNotificationsOpen(true);
    store.pushToast("Failed", "error", 10);
    store.pushToast("Updated", "info", 1);
    store.setNotificationsOpen(false);
    assert.deepEqual(useExtUi.getState().notifications.map((n) => n.kind), ["info", "error", "warning", "info"]);
    assert.ok(useExtUi.getState().notifications.every((n) => !n.unread));
    const [warning, error] = useExtUi.getState().toasts;
    assert.deepEqual([warning.kind, error.kind], ["warning", "error"]);
    store.dismissToast(warning.id);
    assert.deepEqual(useExtUi.getState().toasts, [error]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(useExtUi.getState().toasts, []);
    assert.deepEqual(useExtUi.getState().notifications.map((n) => n.message), ["Updated", "Failed", warningMessage, "Ready"]);
    assert.equal(useExtUi.getState().notifications[2]?.taskId, "pi");

    store.pushToast("Another warning", "warning", 10);
    store.clearNotifications();
    assert.deepEqual(useExtUi.getState().notifications, []);
    assert.equal(useExtUi.getState().toasts[0]?.message, "Another warning");
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    useExtUi.setState(store);
  }
});

test("notification history merges recent repeats per task, resurfaces unread items and stays bounded", () => {
  const store = useExtUi.getState();
  try {
    store.pushToast("Indexed", "info", 1, "one");
    store.pushToast("Indexed", "info", 1, "two");
    store.setNotificationsOpen(true);
    store.setNotificationsOpen(false);
    store.pushToast("Indexed", "info", 1, "one");
    const [latest, previous] = useExtUi.getState().notifications;
    assert.equal(latest.count, 2);
    assert.equal(latest.unread, true);
    assert.equal(previous.unread, false);
    store.removeNotification(latest.id);
    assert.deepEqual(useExtUi.getState().notifications, [previous]);
    store.pushToast("Indexed", "warning", 1, "two");
    assert.deepEqual(useExtUi.getState().notifications.map((n) => [n.kind, n.count]), [["warning", 1], ["info", 1]]);
    store.pushToast("   ");
    assert.equal(useExtUi.getState().notifications.length, 2);
    for (let i = 0; i < 104; i++) store.pushToast(String(i));
    assert.equal(useExtUi.getState().notifications.length, 100);
    assert.equal(useExtUi.getState().notifications.at(-1)?.message, "4");
    assert.equal(useExtUi.getState().toasts.length, 1);
  } finally {
    useExtUi.setState(store);
  }
});

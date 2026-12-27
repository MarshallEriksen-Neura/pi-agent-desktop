import assert from "node:assert/strict";
import test from "node:test";
import { useExtUi } from "../../src/lib/pi/ext-ui";

test("only ordinary notifications enter the drawer and clearing it leaves live toasts alone", async () => {
  const store = useExtUi.getState();
  try {
    store.pushToast("Ready");
    store.pushToast("Check the connection", "warning", 10);
    store.setNotificationsOpen(true);
    store.pushToast("Failed", "error", 10);
    store.pushToast("Updated", "info", 1);
    store.setNotificationsOpen(false);
    assert.deepEqual(useExtUi.getState().notifications.map((n) => n.message), ["Updated", "Ready"]);
    assert.ok(useExtUi.getState().notifications.every((n) => !n.unread));
    store.clearNotifications();
    assert.deepEqual(useExtUi.getState().notifications, []);
    const [warning, error] = useExtUi.getState().toasts;
    assert.deepEqual([warning.kind, error.kind], ["warning", "error"]);
    store.dismissToast(warning.id);
    assert.deepEqual(useExtUi.getState().toasts, [error]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(useExtUi.getState().toasts, []);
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
    store.pushToast("   ");
    assert.equal(useExtUi.getState().notifications.length, 1);
    for (let i = 0; i < 104; i++) store.pushToast(String(i));
    assert.equal(useExtUi.getState().notifications.length, 100);
    assert.equal(useExtUi.getState().notifications.at(-1)?.message, "4");
    assert.deepEqual(useExtUi.getState().toasts, []);
  } finally {
    useExtUi.setState(store);
  }
});

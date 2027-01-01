import assert from "node:assert/strict";
import test from "node:test";
import {
  configureDesktopBackend, resetBackendContainerForTests, type BackendPorts,
} from "../../src/lib/backend/composition/container";
import { desktopNotificationPort } from "../../src/lib/backend/desktop/notification";
import type { PiProcessPort } from "../../src/lib/backend/ports/pi-process";
import { firePetNotificationForTest } from "../../src/lib/pet/bridge";
import { clearChatStores, getChatStore } from "../../src/lib/pi/chat";
import { configurePiClientForTests, resetPiClientForTests } from "../../src/lib/pi/client";
import { getActiveTaskId, setActiveTaskId, setSessionTitle, getSessionTitle } from "../../src/lib/pi/task-context";
import { useUI } from "../../src/lib/store";

test("desktop task alerts follow successful settlements, even with a stale Windows permission cache", async () => {
  const taskId = "default";
  const active = getActiveTaskId();
  const title = getSessionTitle(taskId);
  const settings = useUI.getState().notificationSettings;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const alerts: { title: string; body: string; sound: boolean }[] = [];
  let granted = true;
  let line!: (data: string) => void;
  const process: PiProcessPort = {
    taskId, async start() {}, async stop() {}, async send() {},
    onLine(handler) { line = handler; return () => {}; },
    onExit: () => () => {}, onStderr: () => () => {},
  };
  const emit = (type: string, fields = {}) => line(JSON.stringify({ type, ...fields }));
  const reply = (text: string, stopReason = "stop") => {
    emit("message_start");
    emit("message_update", { assistantMessageEvent: { type: "text_end", content: text } });
    emit("message_end", { message: { role: "assistant", stopReason } });
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      Notification: { permission: "denied" },
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        async invoke(command: string, args: (typeof alerts)[number]) {
          if (command === "plugin:notification|is_permission_granted") return granted;
          if (command === "desktop_notify") alerts.push(args);
        },
      },
    } });
    const page = { visibilityState: "visible" };
    Object.defineProperty(globalThis, "document", { configurable: true, value: page });
    configureDesktopBackend({ notification: desktopNotificationPort } as BackendPorts);
    assert.equal(await desktopNotificationPort.refreshPermission(), "granted");
    setActiveTaskId(taskId);
    setSessionTitle(taskId, "Review");
    useUI.setState({ notificationSettings: { enabled: true, sound: true } });
    configurePiClientForTests(process);
    const chat = getChatStore(taskId);
    chat.getState().init();

    emit("agent_start");
    reply("working", "toolUse");
    emit("tool_execution_start", { toolName: "read", toolCallId: "a" });
    emit("tool_execution_end", { toolCallId: "a" });
    emit("agent_end", { willRetry: true });
    await flush();
    assert.equal(alerts.length, 0);
    reply("  final result  ");
    await flush();
    assert.equal(alerts.length, 0);
    emit("agent_settled");
    page.visibilityState = "hidden";
    firePetNotificationForTest("review");
    emit("agent_settled");
    await flush();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /Review/);
    assert.equal(alerts[0].body, "final result");
    assert.equal(alerts[0].sound, true);

    setActiveTaskId("other");
    emit("agent_start");
    reply("stopping");
    chat.setState({ stopping: true });
    emit("agent_settled");
    chat.setState({ stopping: false });
    emit("agent_start");
    reply("partial");
    emit("agent_settled", { aborted: true });
    for (const reason of ["aborted", "error", "length"]) {
      emit("agent_start");
      reply("partial", reason);
      emit("agent_settled");
    }
    emit("agent_start");
    emit("agent_settled");
    emit("agent_start");
    reply("partial");
    emit("auto_retry_start", { attempt: 1, maxAttempts: 1 });
    emit("auto_retry_end", { success: false, attempt: 1, finalError: "exhausted" });
    emit("agent_settled");
    await flush();
    assert.equal(alerts.length, 1);

    emit("agent_start");
    useUI.setState({ notificationSettings: { enabled: true, sound: false } });
    const background = "a".repeat(59);
    reply(background + "🎉");
    emit("agent_settled");
    await flush();
    assert.deepEqual(alerts.map((a) => a.body), ["final result", background + "…"]);
    assert.equal(alerts[1].sound, false);
    granted = false;
    emit("agent_start");
    reply("blocked");
    emit("agent_settled");
    await flush();
    assert.equal(alerts.length, 2);
    assert.equal(desktopNotificationPort.getPermission(), "denied");
  } finally {
    clearChatStores();
    resetPiClientForTests();
    resetBackendContainerForTests();
    useUI.setState({ notificationSettings: settings });
    setActiveTaskId(active);
    setSessionTitle(taskId, title);
    for (const [key, descriptor] of [["window", originalWindow], ["document", originalDocument]] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

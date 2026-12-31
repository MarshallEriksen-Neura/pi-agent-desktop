import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserBackendPorts } from "../../src/lib/backend/composition/browser";
import { configureBrowserBackend, resetBackendContainerForTests } from "../../src/lib/backend/composition/container";
import { clearChatStores, getChatStore, type ChatMessage } from "../../src/lib/pi/chat";
import { resetPiClientForTests } from "../../src/lib/pi/client";
import { resetPiStoreForTests } from "../../src/lib/pi/store";
import { configureChatRecovery, resetChatRecoveryForTests } from "../../src/lib/orchestration/chat-recovery";
import { decodeSessionMessages } from "../../src/lib/backend/session-cache";
import { useExtUi } from "../../src/lib/pi/ext-ui";
import { t } from "../../src/lib/i18n";
import { setActiveTaskId } from "../../src/lib/pi/task-context";
import { imageGenerationError } from "../../src/lib/pi/image-generation";
import {
  configureSessionDependenciesForTests, flushActiveSession, useSessions, type ChatSessionMeta,
} from "../../src/lib/pi/sessions";

const png = "data:image/png;base64,eA==";
const request = {
  provider: "fixture", model: "paint", prompt: "a fox", api: "openai-images",
  images: [png], aspectRatio: "3:2", size: "1K",
};

function setup() {
  const ports = createBrowserBackendPorts();
  const sent: string[] = [];
  const entries: unknown[] = [];
  ports.createPiProcess = (taskId = "default") => {
    let line: ((value: string) => void) | undefined;
    return {
      taskId,
      start: async () => {}, stop: async () => {},
      onLine(handler) { line = handler; return () => { line = undefined; }; },
      onStderr: () => () => {}, onExit: () => () => {},
      async send(cmd) {
        sent.push(cmd.type);
        const data = cmd.type === "get_state" ? { sessionFile: taskId + ".jsonl" }
          : cmd.type === "get_entries" ? { entries, leafId: "u2" }
          : cmd.type === "get_available_models" ? { models: [] } : { commands: [] };
        queueMicrotask(() => line?.(JSON.stringify({
          type: "response", id: (cmd as { id?: string }).id, command: cmd.type, success: true, data,
        })));
      },
    };
  };
  configureBrowserBackend(ports);
  return { ports, sent, entries };
}

test.afterEach(() => {
  resetPiStoreForTests();
  clearChatStores();
  resetPiClientForTests();
  resetBackendContainerForTests();
  resetChatRecoveryForTests();
  useExtUi.setState({ toasts: [], notifications: [] });
  configureSessionDependenciesForTests(null);
  setActiveTaskId("default");
});

test("reference images and failures retry through the image port only", async () => {
  const { ports, sent } = setup();
  const chat = getChatStore("draw");
  chat.getState().init();
  let count = 0;
  ports.piConfiguration.generateImage = async (input) => {
    assert.deepEqual(input, request);
    if (++count === 1) throw new Error("http:400");
    return [png, "https://example.invalid/image", "data:image/svg+xml;base64,eA=="];
  };
  await chat.getState().generateImage(request);
  assert.equal(chat.getState().messages[1].errorText, imageGenerationError("http:400"));
  chat.getState().load(decodeSessionMessages(JSON.stringify(chat.getState().messages)));
  await chat.getState().retryLast();
  const { messages, streaming, generatingImage } = chat.getState();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0].images, [png]);
  assert.equal(messages[0].text, request.prompt);
  assert.deepEqual(messages[1].tools[0].images, [png]);
  assert.equal(messages[1].tools[0].status, "done");
  assert.equal(streaming || generatingImage, false);
  assert.equal(count, 2);
  assert.deepEqual(sent, []);
});

test("retrying a cached image in an SSH task never calls the local service or chat", async () => {
  const { ports, sent } = setup();
  const chat = getChatStore("ssh");
  let calls = 0;
  ports.piConfiguration.generateImage = async () => { calls++; return [png]; };
  configureChatRecovery({ getTarget: () => ({ executionBinding: {
    kind: "ssh", profileId: "host", profileRevision: 1, hostAlias: "host",
    remoteCwd: "/project", launcherProtocolVersion: 1,
  } }) });
  chat.getState().load([{
    id: "msg-9", role: "user", text: request.prompt, thinking: "", tools: [], streaming: false,
    imageGeneration: { provider: request.provider, model: request.model, api: request.api },
  }]);
  await chat.getState().retryLast();
  assert.equal(calls, 0);
  assert.deepEqual(sent, []);
  assert.equal(chat.getState().messages[1].errorText, imageGenerationError("targetChanged"));
});

test("an SSH image retry refuses a changed profile revision and never falls back to local", async () => {
  const { ports, sent } = setup();
  const chat = getChatStore("ssh");
  let calls = 0;
  let profileRevision = 1;
  configureChatRecovery({ getTarget: () => ({ executionBinding: {
    kind: "ssh", profileId: "host", profileRevision, hostAlias: "host",
    remoteCwd: "/project", launcherProtocolVersion: 1,
  } }) });
  ports.piConfiguration.generateImage = async (payload, _signal, binding) => {
    calls++;
    assert.equal(binding?.kind, "ssh");
    assert.deepEqual(payload, request);
    throw new Error("http:404");
  };
  await chat.getState().generateImage({ ...request, targetKey: "ssh:host@1:/project" });
  assert.equal(chat.getState().messages[1].errorText, imageGenerationError("http:404"));
  profileRevision++;
  await chat.getState().retryLast();
  assert.equal(chat.getState().messages[1].errorText, imageGenerationError("targetChanged"));
  assert.equal(calls, 1);
  assert.deepEqual(sent, []);
});

test("stopping, clearing, loading and disposing isolate delayed responses from other runs", async () => {
  const { ports, sent } = setup();
  const chat = getChatStore("draw");
  const runs: { signal: AbortSignal; finish: (value: string[]) => void }[] = [];
  ports.piConfiguration.generateImage = (_, signal) => new Promise((finish) => runs.push({ signal, finish }));
  const pending = chat.getState().generateImage(request);
  assert.ok(chat.getState().streaming && chat.getState().generatingImage);
  await chat.getState().generateImage(request);
  await chat.getState().steer("ignored");
  await chat.getState().send("ignored");
  assert.equal(runs.length, 1);
  const before = chat.getState().messages;
  await chat.getState().abort();
  assert.ok(runs[0].signal.aborted);
  assert.equal(chat.getState().generatingImage, false);
  const next = chat.getState().retryLast();
  runs[0].finish([png]);
  await pending;
  assert.ok(chat.getState().generatingImage);
  chat.getState().load(before);
  assert.ok(runs[1].signal.aborted);
  assert.equal(chat.getState().messages[1].tools[0].status, "error");
  runs[1].finish([png]);
  await next;
  const third = chat.getState().retryLast();
  chat.getState().clear();
  assert.ok(runs[2].signal.aborted);
  runs[2].finish([png]);
  await third;
  assert.deepEqual(chat.getState().messages, []);
  const last = chat.getState().generateImage(request);
  chat.getState().dispose();
  assert.ok(runs[3].signal.aborted);
  runs[3].finish([png]);
  await last;
  assert.equal(chat.getState().messages[1].tools[0].images, undefined);
  assert.deepEqual(sent, []);
});

test("desktop images survive both native JSONL and RPC restore without a chat title request", async () => {
  const { ports, sent, entries } = setup();
  const sessions: ChatSessionMeta[] = ["draw", "other"].map((id) => ({
    id, projectRoot: "D:/fixture", sessionPath: id + ".jsonl", name: "", preview: "", createdAt: 1, updatedAt: 1,
  }));
  const saved = new Map<string, ChatMessage[]>();
  let titles = 0;
  let failSave = false;
  let useFile = true;
  ports.piConfiguration.generateImage = async () => [png];
  configureSessionDependenciesForTests({
    projectRoot: () => "D:/fixture", desktopFeatures: true,
    repository: {
      ...ports.sessionRepository, list: async () => sessions, delete: async () => {},
      load: async (_, id) => decodeSessionMessages(JSON.stringify(saved.get(id) ?? [])),
      save: async (_, session) => {
        if (failSave) throw new Error("disk full");
        saved.set(session.id, structuredClone(session.messages));
      },
      generateTitle: async () => { titles++; return "unexpected"; },
      readNativeTranscript: async (_, path) => useFile || path === "other.jsonl"
        ? [{ type: "session", version: 3 }, ...(path === "draw.jsonl" ? entries : [])]
            .map((e) => JSON.stringify(e)).join("\n")
        : null,
    },
  });
  useSessions.setState({ sessions, activeId: null, projectRoot: "D:/fixture" });
  try {
    await useSessions.getState().switchSession("draw");
    const original = getChatStore("draw");
    await original.getState().generateImage(request);
    assert.equal(titles, 0);
    failSave = true;
    await flushActiveSession();
    await flushActiveSession();
    assert.equal(useExtUi.getState().toasts.filter((toast) => toast.message === t("agent.drawPersistenceFailed")).length, 1);
    failSave = false;
    await useSessions.getState().switchSession("other");
    await useSessions.getState().switchSession("draw");
    const chat = getChatStore("draw");
    assert.notEqual(original, chat);
    const imagePair = chat.getState().messages;
    assert.deepEqual(imagePair[1].tools[0].images, [png]);
    await chat.getState().generateImage({ ...request, prompt: "a bird" });
    const all = chat.getState().messages;
    assert.equal(new Set(all.map((m) => m.id)).size, 4);
    assert.deepEqual(all.slice(0, 2), imagePair);
    const user: ChatMessage = { id: "old", role: "user", text: "old", thinking: "", tools: [], streaming: false };
    chat.getState().load([user, ...imagePair, { ...user, id: "next" }]);
    await flushActiveSession();
    entries.push(
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: "first" } },
      { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "answer" } },
      { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "second" } },
    );
    for (useFile of [true, false]) {
      await useSessions.getState().switchSession("other");
      await useSessions.getState().switchSession("draw");
      const restored = getChatStore("draw").getState().messages;
      assert.deepEqual(restored.map((m) => m.text), ["first", "answer", "a fox", "", "second"]);
      assert.deepEqual(restored[3].tools[0].images, [png]);
    }
    assert.ok(sent.includes("get_entries"));
    assert.equal(sent.includes("prompt"), false);
  } finally {
    useSessions.setState({ activeId: null });
    for (const { id } of sessions) await useSessions.getState().deleteSession(id);
    useSessions.setState({ sessions: [], activeId: null });
  }
});

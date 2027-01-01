import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserBackendPorts } from "../../src/lib/backend/composition/browser";
import { configureBrowserBackend, resetBackendContainerForTests } from "../../src/lib/backend/composition/container";
import { clearChatStores, getChatStore, type ChatMessage } from "../../src/lib/pi/chat";
import { resetPiClientForTests } from "../../src/lib/pi/client";
import { getPiStore, resetPiStoreForTests } from "../../src/lib/pi/store";
import type { PiCommand } from "../../src/lib/pi/protocol";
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
  const prompts: Extract<PiCommand, { type: "prompt" }>[] = [];
  const replies = { refuse: false, queue: false };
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
        if (cmd.type === "prompt") prompts.push(cmd);
        if (cmd.type === "prompt" && replies.queue) {
          const snapshot = JSON.stringify({ type: "queue_update", followUp: [cmd.message] });
          line?.(snapshot);
          line?.(snapshot);
        }
        const data = cmd.type === "get_state" ? { sessionFile: taskId + ".jsonl" }
          : cmd.type === "get_entries" ? { entries, leafId: "u2" }
          : cmd.type === "get_available_models" ? { models: [] } : { commands: [] };
        queueMicrotask(() => line?.(JSON.stringify({
          type: "response", id: (cmd as { id?: string }).id, command: cmd.type,
          success: cmd.type !== "prompt" || !replies.refuse, data,
        })));
      },
    };
  };
  configureBrowserBackend(ports);
  return { ports, sent, entries, prompts, replies };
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

test("a direct drawing reaches the next chat prompt once, including on retry, without duplicating the bubble", async () => {
  const { ports, prompts, replies } = setup();
  const chat = getChatStore("draw");
  getPiStore("draw").setState({ status: "ready" });
  const output = "data:image/jpeg;base64,YQ==";
  ports.piConfiguration.generateImage = async () => [output];
  await chat.getState().generateImage(request);
  chat.getState().load(decodeSessionMessages(JSON.stringify(chat.getState().messages)));
  await chat.getState().send("  ");
  assert.equal(prompts.length, 0);
  replies.refuse = true;
  const question = "这张图片配什么文字？";
  await chat.getState().send(question);
  assert.deepEqual(prompts[0].images, [{ type: "image", mimeType: "image/jpeg", data: "YQ==" }]);
  assert.ok(prompts[0].message.includes(request.prompt) && prompts[0].message.includes(question));
  assert.equal(chat.getState().messages[2].text, question);
  assert.equal(chat.getState().messages[2].images, undefined);
  replies.refuse = false;
  await chat.getState().retryLast();
  assert.deepEqual(prompts[1].images, prompts[0].images);
  assert.equal(prompts[1].message, prompts[0].message);
  await chat.getState().steer("shorter");
  assert.equal(prompts[2].images, undefined);
  chat.setState({ streaming: false });
  await chat.getState().send("again");
  assert.equal(prompts[3].message, "again");
  assert.equal(prompts[3].images, undefined);
});

test("large explicit attachments do not crowd out the previous drawing", async () => {
  const { ports, prompts } = setup();
  const chat = getChatStore("draw");
  getPiStore("draw").setState({ status: "ready" });
  ports.piConfiguration.generateImage = async () => [png];
  await chat.getState().generateImage(request);
  const extra = "data:image/jpeg;base64," + "A".repeat(32 * 1024 * 1024);
  await chat.getState().send("compare", [extra]);
  assert.equal(prompts[0].images?.length, 2);
  assert.equal(prompts[0].images?.[0].data.length, 32 * 1024 * 1024);
  assert.equal(prompts[0].images?.[1].data, "eA==");
});

test("a queued drawing follow-up keeps the original bubble and visible question", async () => {
  const { ports, prompts, replies } = setup();
  const chat = getChatStore("draw");
  chat.getState().init();
  getPiStore("draw").setState({ status: "ready" });
  ports.piConfiguration.generateImage = async () => [png];
  await chat.getState().generateImage(request);
  replies.queue = true;
  await chat.getState().send("caption");
  assert.equal(prompts[0].images?.length, 1);
  const { messages, queue } = chat.getState();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].id, messages[2].id);
  assert.equal(queue[0].text, "caption");
});

test("only the latest successful turn is bridged, preserving explicit attachments and commands", async () => {
  const { ports, prompts } = setup();
  const chat = getChatStore("draw");
  getPiStore("draw").setState({ status: "ready", currentModel: {
    provider: "fixture", id: "vision", input: ["text", "image"],
  } });
  ports.piConfiguration.generateImage = async () => [png];
  await chat.getState().generateImage(request);
  const extra = "data:image/jpeg;base64,YQ==";
  ports.piConfiguration.generateImage = async () => [extra, "data:image/webp;base64,Yg=="];
  await chat.getState().generateImage({ ...request, prompt: "a bird" });
  await chat.getState().send("/help");
  assert.equal(prompts[0].message, "/help");
  assert.equal(prompts[0].images, undefined);
  chat.setState({ streaming: false });
  await chat.getState().send("compare", [extra]);
  assert.deepEqual(prompts[1].images?.map(i => i.data), ["YQ==", "Yg=="]);
  assert.ok(prompts[1].message.includes("a bird") && !prompts[1].message.includes("a fox"));
  assert.deepEqual(chat.getState().messages.at(-1)?.images, [extra]);
  chat.setState({ streaming: false });
  ports.piConfiguration.generateImage = async () => { throw Error("cancelled"); };
  await chat.getState().generateImage(request);
  await chat.getState().send("failed");
  assert.equal(prompts[2].message, "failed");
  assert.equal(prompts[2].images, undefined);
});

test("text-only models get the previous prompt, and another target gets neither prompt nor image", async () => {
  const { ports, prompts } = setup();
  const chat = getChatStore("draw");
  getPiStore("draw").setState({ status: "ready", currentModel: {
    provider: "fixture", id: "text", input: ["text"],
  } });
  ports.piConfiguration.generateImage = async () => [png];
  await chat.getState().generateImage(request);
  const pair = chat.getState().messages;
  await chat.getState().send("caption");
  assert.ok(prompts[0].message.includes(request.prompt));
  assert.equal(prompts[0].images, undefined);
  configureChatRecovery({ getTarget: () => ({ executionBinding: {
    kind: "ssh", profileId: "other", profileRevision: 2, hostAlias: "host",
    remoteCwd: "/project", launcherProtocolVersion: 1,
  } }) });
  chat.getState().load(pair);
  getPiStore("draw").setState({ currentModel: null });
  await chat.getState().send("new");
  assert.equal(prompts[1].message, "new");
  assert.equal(prompts[1].images, undefined);
});

test("text-only chat keeps a rejected screenshot for retry and never sends a stripped prompt", async () => {
  const { prompts } = setup();
  const chat = getChatStore("draw");
  const store = getPiStore("draw");
  store.setState({ status: "ready", currentModel: { provider: "fixture", id: "plain", input: ["text"] } });
  await chat.getState().send("", [png]);
  assert.equal(chat.getState().messages.at(-1)?.errorText, t("agent.visionUnavailable"));
  assert.deepEqual(chat.getState().messages[0].images, [png]);
  await chat.getState().steer("read this", [png]);
  assert.equal(prompts.length, 0);
  store.setState({ currentModel: { provider: "fixture", id: "vision", input: ["text", "image"] } });
  await chat.getState().retryLast();
  assert.deepEqual(prompts[0].images, [{ type: "image", mimeType: "image/png", data: "eA==" }]);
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
  const { ports, sent, entries, prompts } = setup();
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
    const active = getChatStore("draw");
    active.getState().load(imagePair);
    getPiStore("draw").setState({ status: "ready" });
    const attachment = "data:image/jpeg;base64,YQ==";
    await active.getState().send("caption", [attachment]);
    const [prompt] = prompts;
    assert.equal(prompt.images?.length, 2);
    entries.splice(0, entries.length, { type: "message", id: "u2", parentId: null, message: {
      role: "user", content: [{ type: "text", text: prompt.message }, ...prompt.images!],
    } });
    active.setState({ streaming: false });
    await flushActiveSession();
    for (useFile of [true, false]) {
      if (!useFile) {
        // Pi may reject a generated image during decoding and append a hint.
        // Never remove the user's own image in its place.
        entries.splice(0, entries.length, { type: "message", id: "u2", parentId: null, message: {
          role: "user", content: [{ type: "text", text: prompt.message + "\n\nimage omitted" }, prompt.images![0]],
        } });
      }
      await useSessions.getState().switchSession("other");
      await useSessions.getState().switchSession("draw");
      const restored = getChatStore("draw").getState().messages;
      assert.deepEqual(restored.map(m => m.text), ["a fox", "", useFile ? "caption" : "caption\n\nimage omitted"]);
      assert.deepEqual(restored[1].tools[0].images, [png]);
      assert.deepEqual(restored[2].images, [attachment]);
    }
  } finally {
    useSessions.setState({ activeId: null });
    for (const { id } of sessions) await useSessions.getState().deleteSession(id);
    useSessions.setState({ sessions: [], activeId: null });
  }
});

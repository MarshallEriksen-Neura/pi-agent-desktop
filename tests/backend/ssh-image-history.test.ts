import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserBackendPorts } from "../../src/lib/backend/composition/browser";
import { configureBrowserBackend, resetBackendContainerForTests } from "../../src/lib/backend/composition/container";
import { piManagementTargetKey } from "../../src/lib/backend/ports/pi-management";
import { clearChatStores, getChatStore, type ChatMessage } from "../../src/lib/pi/chat";
import { resetPiClientForTests } from "../../src/lib/pi/client";
import { useSessions, type ChatSessionMeta } from "../../src/lib/pi/sessions";
import { resetPiStoreForTests } from "../../src/lib/pi/store";
import { setActiveTaskId } from "../../src/lib/pi/task-context";

const binding = {
  kind: "ssh" as const, profileId: "draw", profileRevision: 3, hostAlias: "host",
  remoteCwd: "/srv/app", launcherProtocolVersion: 1, expectedServerId: "account",
};
const targetKey = piManagementTargetKey(binding, null);
const image = "data:image/png;base64,iVBORw0KGgo=";

function turn(id: string, key?: string): ChatMessage[] {
  const common = {
    thinking: "", streaming: false,
    imageGeneration: { provider: "proxy", model: "art", targetKey: key },
  };
  return [
    { ...common, id: id + "-u", role: "user", text: id, tools: [] },
    { ...common, id, role: "assistant", text: "", tools: [
      { id: "image-" + id, name: "Generate image", status: "done", images: [image] },
    ] },
  ];
}

test("SSH cache and archive reads cannot overwrite a newer image turn", async () => {
  const previous = useSessions.getState();
  const ports = createBrowserBackendPorts();
  const meta: ChatSessionMeta = {
    id: "remote-image-race", authoritySessionId: "native", remoteServerId: "account",
    executionBinding: binding, name: "art", preview: "", projectRoot: "history",
    sessionPath: "/session", createdAt: 1, updatedAt: 2,
  };
  configureBrowserBackend(ports);
  const chat = getChatStore(meta.id);
  const stages: string[] = [];
  ports.sessionRepository.load = async () => {
    chat.setState({ messages: turn("fresh", targetKey) });
    return turn("stale", targetKey);
  };
  ports.remoteProfiles.remoteSessions = async (_id, _rev, request) => {
    if (request.operation === "activate") {
      stages.push(chat.getState().messages[0]?.text);
      throw new Error("sessionConflict");
    }
    chat.setState({ generatingImage: true, streaming: true });
    return { ok: true, serverId: "account", session: { ...meta, id: "native" },
      transcript: [
        { type: "session", version: 3, id: "native", cwd: binding.remoteCwd },
        { type: "message", id: "entry", parentId: null, message: { role: "user", content: "old" } },
      ].map(item => JSON.stringify(item)).join("\n") };
  };
  useSessions.setState({ sessions: [meta], activeId: null, projectRoot: "history", executionBinding: binding });
  try {
    await useSessions.getState().switchSession(meta.id);
    assert.deepEqual(stages, ["fresh"]);
    assert.equal(chat.getState().generatingImage, true);
    assert.deepEqual(chat.getState().messages.map(m => m.text), ["fresh", ""]);
  } finally {
    useSessions.setState(previous);
    setActiveTaskId(previous.activeId);
    resetPiStoreForTests();
    clearChatStores();
    resetPiClientForTests();
    resetBackendContainerForTests();
  }
});

test("SSH cache, archive and RPC restore keep only same-target images and use native chat", async () => {
  const previous = useSessions.getState();
  const ports = createBrowserBackendPorts();
  const meta: ChatSessionMeta = {
    id: "remote-image-history", authoritySessionId: "native", remoteServerId: "account",
    executionBinding: binding, name: "art", preview: "", projectRoot: "history",
    sessionPath: "/session", createdAt: 1, updatedAt: 2,
  };
  const chat = () => getChatStore(meta.id).getState();
  const texts = () => chat().messages.map(m => m.text);
  const entry = (text: string) => ({
    type: "message", id: "first", parentId: null, message: { role: "user", content: text },
  });
  const stages: string[][] = [];
  const saved: ChatMessage[][] = [];
  ports.sessionRepository.load = async () => [
    { id: "old", role: "user", text: "cached", tools: [], thinking: "", streaming: false },
    ...turn("local"), ...turn("old-revision", "ssh:draw@2:/srv/app"),
    ...turn("other-project", "ssh:draw@3:/srv/other"), ...turn("correct", targetKey),
  ];
  ports.sessionRepository.save = async (_, row) => { saved.push(row.messages); };
  ports.remoteProfiles.list = async () => [];
  ports.remoteProfiles.remoteSessions = async (_id, _rev, request) => {
    const session = { ...meta, id: "native" };
    const response = { ok: true as const, serverId: "account", session };
    if (request.operation === "activate") {
      stages.push(texts());
      return { ...response, resumePath: "/session" };
    }
    assert.equal(request.operation, "read");
    return { ...response, transcript: [
      { type: "session", version: 3, id: "native", cwd: binding.remoteCwd }, entry("archive"),
    ].map(item => JSON.stringify(item)).join("\n") };
  };
  ports.createPiProcess = (taskId = "default") => {
    let line: ((json: string) => void) | undefined;
    return {
      taskId, start: async () => { stages.push(texts()); }, stop: async () => {},
      onLine(handler) { line = handler; return () => { line = undefined; }; },
      onStderr: () => () => {}, onExit: () => () => {},
      async send(cmd) {
        const data = cmd.type === "get_state" ? { sessionFile: "/session", sessionId: "native" }
          : cmd.type === "get_entries" ? { entries: [entry("rpc")], leafId: "first" }
          : cmd.type === "get_available_models" ? { models: [] } : { commands: [] };
        queueMicrotask(() => line?.(JSON.stringify({
          type: "response", id: (cmd as { id?: string }).id, command: cmd.type, success: true, data,
        })));
      },
    };
  };
  configureBrowserBackend(ports);
  useSessions.setState({ sessions: [meta], activeId: null, projectRoot: "history", executionBinding: binding });
  try {
    await useSessions.getState().switchSession(meta.id);
    assert.deepEqual(stages, [["cached", "correct", ""], ["archive", "correct", ""]]);
    assert.deepEqual(texts(), ["rpc", "correct", ""]);
    assert.deepEqual(saved.at(-1)?.at(-1)?.tools[0]?.images, [image]);
  } finally {
    useSessions.setState(previous);
    setActiveTaskId(previous.activeId);
    resetPiStoreForTests();
    clearChatStores();
    resetPiClientForTests();
    resetBackendContainerForTests();
  }
});

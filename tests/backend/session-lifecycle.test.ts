import assert from "node:assert/strict";
import test from "node:test";

import {
  configureBrowserBackend, resetBackendContainerForTests, type BackendPorts,
} from "../../src/lib/backend/composition/container";
import { getChatStore, clearChatStores, type ChatMessage } from "../../src/lib/pi/chat";
import { getPiStore, resetPiStoreForTests } from "../../src/lib/pi/store";
import { setActiveTaskId } from "../../src/lib/pi/task-context";
import { transcriptRowKey } from "../../src/lib/pi/session-transcript";
import type { SessionRepositoryPort } from "../../src/lib/backend/ports";
import type { PiProcessExit, PiProcessPort } from "../../src/lib/backend/ports/pi-process";
import { readCurrentPiSessionPath } from "../../src/lib/orchestration/session-lifecycle";
import { configurePiClientForTests, resetPiClientForTests } from "../../src/lib/pi/client";
import type { PiCommand, PiState } from "../../src/lib/pi/protocol";
import {
  configureSessionDependenciesForTests,
  executionScopeKey,
  peekLatestSessionPath,
  useSessions, flushActiveSession, sessionDisplayName, type ChatSessionMeta,
} from "../../src/lib/pi/sessions";
import type { ExecutionBinding } from "../../src/lib/backend/ports/execution-target";
import type { PiProcessStartOptions } from "../../src/lib/backend/ports/pi-process";
import type { RemotePiProfilePort, RemoteTaskEnsureRequest } from "../../src/lib/backend/ports/remote-profiles";
import type { RemoteSessionSummary, RemoteSessionsRequest } from "../../src/lib/backend/ports/remote-profiles";
import { makeT, t } from "../../src/lib/i18n";

class StateProcess implements PiProcessPort {
  readonly sent: PiCommand[] = [];
  transcript: { entries: unknown[]; leafId: string | null } = { entries: [], leafId: null };
  stopped = false;
  private line: ((line: string) => void) | null = null;

  constructor(private readonly state: PiState, readonly taskId = "default") {}

  async start(): Promise<void> { this.stopped = false; }
  async stop(): Promise<void> { this.stopped = true; }

  onLine(handler: (line: string) => void): () => void {
    this.line = handler;
    return () => { this.line = null; };
  }

  onStderr(_handler: (line: string) => void): () => void {
    return () => undefined;
  }

  onExit(_handler: (exit: PiProcessExit) => void): () => void {
    return () => undefined;
  }

  async send(command: PiCommand): Promise<void> {
    if (this.stopped) throw new Error("Pi is not running");
    this.sent.push(command);
    const request = command as PiCommand & { id?: string };
    queueMicrotask(() => this.line?.(JSON.stringify({
      type: "response",
      command: request.type,
      success: true,
      id: request.id,
      data: request.type === "get_state" ? this.state
        : request.type === "get_available_models" ? { models: [{ id: "test", provider: "test", name: "Test" }] }
        : request.type === "get_entries" ? this.transcript
        : { commands: [] },
    })));
  }
}

test("session resume selection prefers file, then id, then legacy path", async () => {
  for (const [state, expected] of [
    [{ sessionFile: "file.jsonl", sessionId: "id", sessionPath: "legacy" }, "file.jsonl"],
    [{ sessionId: "id", sessionPath: "legacy" }, "id"],
    [{ sessionPath: "legacy" }, "legacy"],
  ] as Array<[PiState, string]>) {
    configurePiClientForTests(new StateProcess(state));
    assert.equal((await readCurrentPiSessionPath()).path, expected);
  }
  resetPiClientForTests();
});

test("latest-session lookup canonicalizes the project scope", async () => {
  let listedProject = "";
  const repository = {
    list: async (scope: { projectRoot: string }) => {
      listedProject = scope.projectRoot;
      return [{ sessionPath: "latest.jsonl" }];
    },
  } as unknown as SessionRepositoryPort;
  configureSessionDependenciesForTests({
    repository,
    desktopFeatures: true,
    projectRoot: () => "D:/Next",
  });
  assert.equal(await peekLatestSessionPath("D:\\Next\\"), "latest.jsonl");
  assert.equal(listedProject, "D:/Next");
  configureSessionDependenciesForTests(null);
});

test("switching away and back rebuilds the chat client and restores autosave", async () => {
  const processes: StateProcess[] = [];
  const saved = new Map<string, ChatMessage[]>();
  let failSave = false;
  const sessions: ChatSessionMeta[] = ["first", "second"].map((id) => ({
    id, name: id, sessionPath: `${id}.jsonl`, preview: "", projectRoot: "D:/project",
    executionBinding: { kind: "local", targetId: "local" }, createdAt: 1, updatedAt: 1,
  }));
  const repository = {
    list: async () => sessions,
    delete: async () => {},
    load: async (_scope, id) => saved.get(id) ?? [],
    save: async (_scope, session) => {
      if (failSave && session.id === "first") throw new Error("disk unavailable");
      saved.set(session.id, session.messages);
    },
    readNativeTranscript: async (_scope, path) => {
      const id = path.replace(".jsonl", "");
      return [
        { type: "session", version: 3, id, cwd: "D:/project", timestamp: new Date(0).toISOString() },
        ...(saved.get(id) ?? []).filter((message) => message.role === "user").map((message, index) => ({
          type: "message", id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null,
          message: { role: "user", content: [{ type: "text", text: message.text }], timestamp: 1 },
        })),
      ].map((entry) => JSON.stringify(entry)).join("\n");
    },
    generateTitle: async () => "",
  } satisfies Partial<SessionRepositoryPort> as unknown as SessionRepositoryPort;
  configureSessionDependenciesForTests({
    repository, desktopFeatures: true, projectRoot: () => "D:/project",
  });
  configureBrowserBackend({
    createPiProcess: (taskId = "default") => {
      const process = new StateProcess({ sessionFile: `${taskId}.jsonl` }, taskId);
      processes.push(process);
      return process;
    },
  } satisfies Partial<BackendPorts> as unknown as BackendPorts);
  useSessions.setState({ sessions, activeId: null, projectRoot: "D:/project" });
  try {
    await useSessions.getState().switchSession("first");
    const original = getChatStore("first");
    await original.getState().send("before switching");
    const firstKey = transcriptRowKey(original.getState().messages[0]);
    original.setState({ streaming: false });
    await useSessions.getState().switchSession("second");
    assert.equal(processes[0].stopped, true, "idle process was reclaimed");
    assert.equal(saved.get("first")?.[0].text, "before switching");

    await useSessions.getState().switchSession("first");
    const replacement = getChatStore("first");
    assert.notEqual(replacement, original);
    assert.equal(replacement.getState().messages[0].text, "before switching");
    assert.equal(replacement.getState().messages[0].id, "entry-0", "fork uses the native ID");
    assert.equal(transcriptRowKey(replacement.getState().messages[0]), firstKey);
    assert.equal(getPiStore("first").getState().status, "ready");
    await replacement.getState().send("after returning");
    assert.notEqual(transcriptRowKey(replacement.getState().messages.at(-1)!), firstKey);
    assert.equal(replacement.getState().messages.some((message) => message.isError), false);
    assert.equal(processes.at(-1)?.sent.filter((command) => command.type === "prompt").length, 1);
    await flushActiveSession();
    assert.equal(saved.get("first")?.at(-1)?.text, "after returning", "autosave was reattached");

    // A running task keeps its client/store, even when no longer focused.
    getPiStore("first").setState({ status: "running" });
    await useSessions.getState().switchSession("second");
    assert.equal(getChatStore("first"), replacement);
    await useSessions.getState().switchSession("first");
    getPiStore("first").setState({ status: "ready" });
    replacement.setState({ streaming: false });

    // Manual /compact can run without a streaming turn or a running Pi status.
    const notice = { phase: "running", reason: "manual", startedAt: Date.now() } as const;
    replacement.setState({ compacting: "manual", compactionNotice: notice });
    await useSessions.getState().switchSession("second");
    assert.equal(getChatStore("second").getState().compactionNotice, undefined);
    await useSessions.getState().switchSession("first");
    assert.equal(getChatStore("first").getState().compactionNotice, notice);
    replacement.setState({ compacting: undefined, compactionNotice: undefined });

    // A failed flush must preserve the only copy of unsaved messages.
    await replacement.getState().send("not persisted yet");
    replacement.setState({ streaming: false });
    failSave = true;
    await useSessions.getState().switchSession("second");
    assert.equal(getChatStore("first"), replacement);
    assert.equal(replacement.getState().messages.at(-1)?.text, "not persisted yet");
    failSave = false;
    await useSessions.getState().switchSession("first");
    await flushActiveSession();
    assert.equal(saved.get("first")?.at(-1)?.text, "not persisted yet");
  } finally {
    failSave = false;
    useSessions.setState({ activeId: null });
    for (const { id } of sessions) await useSessions.getState().deleteSession(id);
    resetPiStoreForTests();
    clearChatStores();
    resetPiClientForTests();
    configureSessionDependenciesForTests(null);
    resetBackendContainerForTests();
    useSessions.setState({ sessions: [], activeId: null });
    setActiveTaskId("default");
  }
});

test("late JSONL and RPC history cannot clear a streaming or just completed turn", async () => {
  const previous = useSessions.getState();
  const sessions: ChatSessionMeta[] = ["late-file", "late-rpc"].map((id) => ({
    id, name: id, sessionPath: id + ".jsonl", preview: "", projectRoot: "D:/project",
    executionBinding: { kind: "local", targetId: "local" }, createdAt: 1, updatedAt: 1,
  }));
  const entry = { type: "message", id: "stale", parentId: null, message: { role: "user", content: "stale" } };
  const answer: ChatMessage = { id: "msg-1", role: "assistant", text: "fresh", tools: [], thinking: "", streaming: false };
  const repository = {
    list: async () => sessions, delete: async () => {}, load: async () => [], save: async () => {},
    readNativeTranscript: async (_scope, path) => {
      if (path !== "late-file.jsonl") return null;
      getChatStore("late-file").setState({ streaming: true, messages: [{ ...answer, streaming: true }] });
      return [JSON.stringify({ type: "session", version: 3 }), JSON.stringify(entry)].join("\n");
    },
  } satisfies Partial<SessionRepositoryPort> as unknown as SessionRepositoryPort;
  configureSessionDependenciesForTests({ repository, desktopFeatures: true, projectRoot: () => "D:/project" });
  configureBrowserBackend({
    createPiProcess: (taskId = "default") => new class extends StateProcess {
      override async send(command: PiCommand) {
        if (command.type === "get_entries") {
          getChatStore(taskId).setState({ streaming: false, messages: [answer] });
          this.transcript = { entries: [entry], leafId: entry.id };
        }
        await super.send(command);
      }
    }({ sessionFile: taskId + ".jsonl" }, taskId),
  } satisfies Partial<BackendPorts> as unknown as BackendPorts);
  useSessions.setState({ sessions, activeId: null, projectRoot: "D:/project" });
  try {
    await useSessions.getState().switchSession("late-file");
    assert.equal(getChatStore("late-file").getState().streaming, true);
    assert.equal(getChatStore("late-file").getState().messages[0].text, "fresh");
    getChatStore("late-file").setState({ streaming: false });
    await useSessions.getState().switchSession("late-rpc");
    assert.equal(getChatStore("late-rpc").getState().messages[0].text, "fresh");
  } finally {
    useSessions.setState({ activeId: null });
    for (const { id } of sessions) await useSessions.getState().deleteSession(id);
    resetPiStoreForTests();
    clearChatStores();
    resetPiClientForTests();
    configureSessionDependenciesForTests(null);
    resetBackendContainerForTests();
    useSessions.setState(previous);
    setActiveTaskId("default");
  }
});

test("WeChat desktop continuation resumes the SSH fork and restores both turns across compaction", async () => {
  const sessionPath = "/srv/forks/desktop.jsonl";
  const binding: ExecutionBinding = {
    kind: "ssh", profileId: "gateway", profileRevision: 1, hostAlias: "gateway",
    remoteCwd: "/srv/app", launcherProtocolVersion: 1,
  };
  const repository = {
    list: async () => [], load: async () => [], save: async () => {}, delete: async () => {},
  } as unknown as SessionRepositoryPort;
  let resumed: string | undefined;
  configureSessionDependenciesForTests({ repository, desktopFeatures: true, projectRoot: () => "/srv/app" });
  configureBrowserBackend({
    remoteProfiles: { list: async () => [] } as unknown as RemotePiProfilePort,
    createPiProcess: (taskId = "default") => {
      const process = new class extends StateProcess {
        override async start(options: PiProcessStartOptions = {}) {
          resumed = options.resumePath;
          await super.start();
        }
      }({ sessionFile: sessionPath }, taskId);
      const message = (id: string, parentId: string | null, role: string, text: string) => ({
        type: "message", id, parentId, message: { role, content: [{ type: "text", text }] },
      });
      process.transcript = { leafId: "d", entries: [
        message("a", null, "user", "First"), message("b", "a", "assistant", "One"),
        { type: "compaction", id: "summary", parentId: "b", firstKeptEntryId: "b", summary: "Greeting" },
        message("c", "summary", "user", "Second"), message("d", "c", "assistant", "Two"),
      ] };
      return process;
    },
  } satisfies Partial<BackendPorts> as unknown as BackendPorts);
  const previous = useSessions.getState();
  try {
    useSessions.setState({
      initialized: true, executionBinding: binding, projectRoot: executionScopeKey(binding, "/srv/app"),
      remoteServerId: "gateway-server", remoteRecords: [], sessions: [], activeId: null,
    });
    await previous.openWeixinFork({ executionBinding: binding, projectRoot: "/srv/app", sessionPath }, "WeChat", () => {});
    const id = useSessions.getState().activeId!;
    assert.equal(resumed, sessionPath);
    assert.deepEqual(getChatStore(id).getState().messages.map((m) => m.text), ["First", "One", "Second", "Two"]);
  } finally {
    const id = useSessions.getState().activeId;
    useSessions.setState({ activeId: null });
    if (id) await useSessions.getState().deleteSession(id);
    resetPiStoreForTests();
    clearChatStores();
    resetPiClientForTests();
    configureSessionDependenciesForTests(null);
    resetBackendContainerForTests();
    useSessions.setState(previous);
    setActiveTaskId("default");
  }
});

test("new remote sessions mint their own task without changing historical task bindings", async () => {
  for (const remoteTaskPending of [false, true]) {
    const binding: ExecutionBinding = {
      kind: "ssh", profileId: "remote-build", profileRevision: 1, hostAlias: "build-host",
      remoteCwd: "/srv/app", launcherProtocolVersion: 1,
      remoteTaskId: "t-old-history", remoteTaskPending,
    };
    const history: ChatSessionMeta = {
      id: "history", name: "Previous conversation", sessionPath: "history.jsonl", preview: "old prompt",
      projectRoot: "ssh:remote-build:app", executionBinding: binding, createdAt: 1, updatedAt: 1,
    };
    const oldMessages: ChatMessage[] = [{
      id: "old-user", role: "user", text: "old prompt", thinking: "", tools: [], streaming: false,
    }];
    const saved = new Map<string, ChatMessage[]>([[history.id, oldMessages]]);
    const persistedBindings = new Map<string, ExecutionBinding>([[history.id, binding]]);
    const starts: Array<{ taskId: string; options: PiProcessStartOptions }> = [];
    const ensured: RemoteTaskEnsureRequest[] = [];
    const statusRequests: string[] = [];
    const repository = {
      load: async (_scope, id) => saved.get(id) ?? [],
      save: async (_scope, session) => {
        saved.set(session.id, session.messages);
        if (session.executionBinding) persistedBindings.set(session.id, session.executionBinding);
      },
      delete: async () => {},
    } satisfies Partial<SessionRepositoryPort> as unknown as SessionRepositoryPort;
    const remoteProfiles = {
      list: async () => [{
        id: binding.profileId,
        revision: binding.profileRevision,
        sshHost: binding.hostAlias,
        launcherProtocolVersion: binding.launcherProtocolVersion,
        lifecycle: "detached",
      }],
      taskStatus: async (_profileId: string, remoteTaskId: string) => {
        statusRequests.push(remoteTaskId);
        return { exists: true, state: "running" };
      },
      ensureTask: async (request: RemoteTaskEnsureRequest) => {
        ensured.push(request);
        const pending = [...persistedBindings.values()].find((item) =>
          item.kind === "ssh" && item.remoteTaskId === request.remoteTaskId && item.remoteTaskPending,
        );
        assert.ok(pending, "remote start follows a durable write-ahead binding");
        return { remoteTaskId: request.remoteTaskId, state: "running", started: true };
      },
    } as unknown as RemotePiProfilePort;
    configureSessionDependenciesForTests({
      repository, desktopFeatures: true, projectRoot: () => history.projectRoot,
    });
    configureBrowserBackend({
      remoteProfiles,
      createPiProcess: (taskId = "default") => new class extends StateProcess {
        override async start(options: PiProcessStartOptions = {}): Promise<void> {
          starts.push({ taskId, options });
          await super.start();
        }
      }({ sessionFile: `${taskId}.jsonl` }, taskId),
    } satisfies Partial<BackendPorts> as unknown as BackendPorts);
    useSessions.setState({
      sessions: [history], activeId: null, projectRoot: history.projectRoot,
      executionBinding: { kind: "local", targetId: "local" },
    });
    try {
      await useSessions.getState().switchSession(history.id);
      assert.deepEqual(getChatStore(history.id).getState().messages, oldMessages);
      const oldEnsureCount = ensured.length;
      const oldStatusCount = statusRequests.length;
      useSessions.getState().setExecutionBinding(binding);
      await useSessions.getState().newSession();
      const newId = useSessions.getState().activeId!;
      assert.notEqual(newId, history.id);
      const created = useSessions.getState().sessions.find((session) => session.id === newId)!;
      assert.equal(created.executionBinding?.kind, "ssh");
      const fresh = created.executionBinding as Extract<ExecutionBinding, { kind: "ssh" }>;
      assert.notEqual(fresh.remoteTaskId, binding.remoteTaskId);
      assert.ok(fresh.remoteTaskId);
      assert.equal(fresh.remoteTaskPending, false);
      assert.deepEqual(fresh, { ...binding, remoteTaskId: fresh.remoteTaskId, remoteTaskPending: false });
      assert.equal(ensured.length, oldEnsureCount + 1, "new session must start a distinct remote task");
      assert.equal(statusRequests.length, oldStatusCount, "new session must not probe the old task for reattach");
      assert.equal(starts.at(-1)?.taskId, newId);
      assert.deepEqual(starts.at(-1)?.options.executionBinding, fresh);
      assert.equal(starts.at(-1)?.options.resumePath, undefined);
      assert.deepEqual(getChatStore(newId).getState().messages, []);
      assert.deepEqual(saved.get(history.id), oldMessages);
      const oldBinding = useSessions.getState().sessions.find((session) => session.id === history.id)!.executionBinding;
      assert.deepEqual(oldBinding, { ...binding, remoteTaskPending: false });
      await useSessions.getState().switchSession(history.id);
      assert.equal(useSessions.getState().activeId, history.id);
      assert.deepEqual(useSessions.getState().executionBinding, oldBinding);
      assert.deepEqual(getChatStore(history.id).getState().messages, oldMessages);
    } finally {
      useSessions.setState({ activeId: null });
      for (const { id } of [...useSessions.getState().sessions]) await useSessions.getState().deleteSession(id);
      resetPiStoreForTests();
      clearChatStores();
      resetPiClientForTests();
      configureSessionDependenciesForTests(null);
      resetBackendContainerForTests();
      useSessions.setState({ sessions: [], activeId: null, executionBinding: { kind: "local", targetId: "local" } });
      setActiveTaskId("default");
    }
  }
});

test("SSH history shows a localized date until the first user message can be recovered", async () => {
  const previous = useSessions.getState();
  const binding = {
    kind: "ssh" as const, profileId: "titles", profileRevision: 1, hostAlias: "host",
    remoteCwd: "/srv/app", launcherProtocolVersion: 1, expectedServerId: "server",
  };
  const record = { id: "native-title", name: "Pi session", preview: "Assistant output", createdAt: 100, updatedAt: 200 };
  const transcript = [
    { type: "session", id: record.id, version: 3, cwd: binding.remoteCwd },
    { type: "message", id: "m1", parentId: null, message: { role: "user", content: "检查历史记录" } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n";
  configureBrowserBackend({
    createPiProcess: (taskId: string) => new StateProcess({}, taskId),
    sessionRepository: { load: async () => [] },
    remoteProfiles: {
      remoteSessions: async (_id: string, _rev: number, request: RemoteSessionsRequest) => {
        const reply = { ok: true, serverId: "server" };
        if (request.operation === "sync") return { ...reply, changes: [record, { ...record, id: "trash", trashed: true }], removedIds: [] };
        if (request.operation === "activate") throw new Error("sessionConflict");
        if (request.operation === "read") return { ...reply, session: record, transcript };
        throw new Error("unexpected operation");
      },
    },
  } as unknown as BackendPorts);
  useSessions.setState({
    executionBinding: binding, projectRoot: "history", remoteServerId: "server",
    remoteRecords: [], sessions: [], activeId: null, trashedSessions: [],
  });
  try {
    const state = useSessions.getState();
    await state.refreshRemoteHistory();
    const row = useSessions.getState().sessions[0];
    assert.equal(row.name, "");
    assert.match(sessionDisplayName(row, makeT("zh")), /^会话 · .*\d/);
    assert.match(sessionDisplayName(useSessions.getState().trashedSessions[0], makeT("en")), /^Chat · .*\d/);
    assert.equal(sessionDisplayName({ ...row, authoritySessionId: null, preview: "" }, makeT("zh")), "新会话");
    assert.equal(sessionDisplayName({ ...row, executionBinding: { kind: "local", targetId: "local" }, name: "Pi session" }, makeT("zh")), "Pi session");
    await state.switchSession(row.id);
    await state.refreshRemoteHistory();
    assert.equal(useSessions.getState().sessions[0].name, "检查历史记录");
    assert.equal(useSessions.getState().sessions[0].updatedAt, record.updatedAt);
  } finally {
    useSessions.setState(previous);
    setActiveTaskId(previous.activeId);
    clearChatStores();
    resetPiClientForTests();
    resetBackendContainerForTests();
  }
});

test("remote history refreshes missing write versions before trash and restore without overwriting conflicts", async () => {
  const previous = useSessions.getState();
  const binding = {
    kind: "ssh" as const, profileId: "history", profileRevision: 1, hostAlias: "host",
    remoteCwd: "/srv/app", launcherProtocolVersion: 1, expectedServerId: "server",
  };
  const legacy = { id: "first", name: "Pi session", preview: "", createdAt: 1, updatedAt: 2 };
  let remote: RemoteSessionSummary = { ...legacy, version: "a".repeat(64), metadataVersion: "b".repeat(64) };
  let legacyOnly = true;
  const writes: RemoteSessionsRequest[] = [];
  configureBrowserBackend({
    sessionRepository: { listTrash: async () => [] },
    remoteProfiles: {
      remoteSessions: async (_id: string, _rev: number, request: RemoteSessionsRequest) => {
        const reply = { ok: true, serverId: "server" };
        if (request.operation === "list") {
          const { version, metadataVersion, ...row } = remote;
          return { ...reply, sessions: [row] };
        }
        if (request.operation === "sync") {
          if (legacyOnly) throw new Error("remoteSessionsUnsupported");
          return { ...reply, changes: [remote], removedIds: [] };
        }
        if (request.operation !== "trash" && request.operation !== "restore") throw new Error("unexpected write");
        writes.push(request);
        assert.equal(request.expectedMetadataVersion, remote.metadataVersion);
        const trashed = request.operation === "trash";
        remote = { ...legacy, trashed, deletedAt: trashed ? 12 : undefined,
          version: (trashed ? "c" : "e").repeat(64), metadataVersion: (trashed ? "d" : "f").repeat(64) };
        return { ...reply, session: remote };
      },
    },
  } as unknown as BackendPorts);
  useSessions.setState({
    executionBinding: binding, projectRoot: "history", remoteServerId: "server",
    remoteRecords: [], sessions: [], activeId: null, trashedSessions: [], trashLoaded: false,
  });
  try {
    const state = useSessions.getState();
    await state.refreshRemoteHistory();
    const first = useSessions.getState().sessions[0];
    assert.equal(first.remoteMetadataVersion, undefined);
    assert.equal(first.name, "");
    useSessions.setState({ sessions: [{ ...first, name: "Recovered from transcript" }] });
    legacyOnly = false;
    await state.deleteSession(first.id);
    await state.refreshRemoteHistory();
    assert.deepEqual(writes.map((request) => request.operation), ["trash"]);
    legacyOnly = true;
    await state.loadTrash();
    const trash = useSessions.getState().trashedSessions[0];
    assert.equal(trash.remoteMetadataVersion, undefined);
    await assert.rejects(state.restoreTrashedSession(trash.tombstoneId, trash), { message: t("session.remoteHistoryReadOnly") });
    legacyOnly = false;
    remote = { ...remote, name: "Changed elsewhere" };
    await assert.rejects(state.restoreTrashedSession(trash.tombstoneId, trash), { message: t("session.remoteMetadataConflict") });
    assert.equal(writes.length, 1);
    legacyOnly = true;
    await state.loadTrash();
    const updated = useSessions.getState().trashedSessions[0];
    legacyOnly = false;
    await state.restoreTrashedSession(updated.tombstoneId, updated);
    await state.refreshRemoteHistory();
    assert.deepEqual(writes.map((request) => request.operation), ["trash", "restore"]);
    assert.equal(useSessions.getState().trashedSessions.length, 0);
  } finally {
    useSessions.setState(previous);
    resetBackendContainerForTests();
  }
});

test("remote history recycles an orphaned desktop copy only after an exact server lookup", async () => {
  const previous = useSessions.getState();
  const binding = {
    kind: "ssh" as const, profileId: "orphan-test", profileRevision: 1, hostAlias: "host",
    remoteCwd: "/srv/app", launcherProtocolVersion: 1, expectedServerId: "server",
  };
  const scope = executionScopeKey(binding, "");
  const orphan: ChatSessionMeta = {
    id: "cached", authoritySessionId: "former-session", name: "", preview: "",
    createdAt: 1, updatedAt: 2, sessionPath: "/srv/pi/session.jsonl", projectRoot: scope,
    executionBinding: binding, remoteServerId: "server",
  };
  const oldTrash = {
    id: "already-trashed", name: "On the server", preview: "", createdAt: 1, updatedAt: 2,
    trashed: true, deletedAt: 2, version: "a".repeat(64), metadataVersion: "b".repeat(64),
  };
  let lookup = "sessionNotFound";
  let cached = true;
  const calls: RemoteSessionsRequest[] = [];
  const localTrash = {
    ...orphan, remoteServerId: undefined, tombstoneId: 1, sessionId: orphan.id,
    targetKey: "ssh:orphan-test", deletedAt: 10,
  };
  configureBrowserBackend({
    sessionRepository: {
      list: async () => cached ? [{ ...orphan, remoteServerId: undefined }] : [],
      listTrash: async () => cached ? [] : [localTrash],
      delete: async (requestScope: { projectRoot: string; targetKey: string }, id: string) => {
        assert.deepEqual(requestScope, { projectRoot: scope, targetKey: "ssh:orphan-test" });
        assert.equal(id, orphan.id);
        cached = false;
      },
      restoreTrash: async () => { cached = true; },
    },
    remoteProfiles: {
      remoteSessions: async (_id: string, _rev: number, request: RemoteSessionsRequest) => {
        calls.push(request);
        assert.equal(request.expectedServerId, "server");
        assert.equal("cwd" in request && request.cwd, binding.remoteCwd);
        if (request.operation === "sync") {
          return { ok: true, serverId: "server", changes: [], removedIds: [] };
        }
        assert.equal(request.operation, "activate");
        if (request.operation !== "activate") throw new Error("unexpected mutation");
        assert.equal(request.sessionId, orphan.authoritySessionId);
        if (lookup === "exists") {
          return { ok: true, serverId: "server", session: { ...oldTrash, id: orphan.authoritySessionId, trashed: false }, resumePath: orphan.sessionPath };
        }
        throw new Error(lookup);
      },
    },
  } as unknown as BackendPorts);
  useSessions.setState({
    executionBinding: binding, projectRoot: scope, remoteServerId: "server",
    remoteRecords: [oldTrash], sessions: [orphan], activeId: null,
    trashedSessions: [{ ...localTrash, remoteServerId: "server", tombstoneId: -1, sessionId: oldTrash.id }],
    trashLoaded: true,
  });
  try {
    const state = useSessions.getState();
    for (const outcome of ["remoteSessionsTransport", "exists"]) {
      lookup = outcome;
      await state.deleteSession(orphan.id);
      assert.equal(cached, true);
      assert.equal(useSessions.getState().sessions[0]?.id, orphan.id);
    }

    lookup = "sessionNotFound";
    await state.deleteSession(orphan.id);
    assert.equal(cached, false);
    assert.equal(useSessions.getState().sessions.length, 0);
    assert.deepEqual(useSessions.getState().trashedSessions.map((row) => row.tombstoneId), [-1, 1]);
    assert.equal(calls.filter((request) => request.operation === "activate").length, 3);

    await state.restoreTrashedSession(1, localTrash);
    assert.equal(cached, true);
    assert.equal(useSessions.getState().sessions[0]?.id, orphan.id);
    assert.deepEqual(useSessions.getState().trashedSessions.map((row) => row.tombstoneId), [-1]);
  } finally {
    useSessions.setState(previous);
    resetBackendContainerForTests();
  }
});

test("remote catalog sync fences stale replies and refreshes conflicts", async () => {
  const binding = {
    kind: "ssh" as const, profileId: "sync-test", profileRevision: 1, hostAlias: "sync-host",
    remoteCwd: "/srv/app", launcherProtocolVersion: 1, expectedServerId: "server-a",
    remoteTaskId: "t-000000000001",
  };
  const original = {
    id: "first", name: "First", preview: "Hello", createdAt: 1, updatedAt: 2,
    version: "a".repeat(64), metadataVersion: "b".repeat(64),
  };
  const previous = useSessions.getState();
  const rows = [original, { ...original, id: "trash", trashed: true, deletedAt: 10 }];
  const calls: import("../../src/lib/backend/ports/remote-profiles").RemoteSessionsRequest[] = [];
  let remote = rows;
  let delay = false;
  let release!: () => void;
  configureBrowserBackend({
    remoteProfiles: {
      remoteSessions: async (_profileId: string, _revision: number, request: typeof calls[number]) => {
        calls.push(request);
        if (request.operation === "sync") {
          const changes = remote.filter((row) => !request.known.some((known) =>
            known.id === row.id && known.version === row.version));
          const removedIds = request.known.filter((known) => !remote.some((row) => row.id === known.id))
            .map((known) => known.id);
          if (delay) {
            delay = false;
            await new Promise<void>((resolve) => { release = resolve; });
          }
          return { ok: true, serverId: "server-a", changes, removedIds };
        }
        if (request.operation === "rename") {
          if (request.expectedMetadataVersion !== remote[0].metadataVersion) throw new Error("sessionMetadataConflict");
          const updated = { ...remote[0], name: request.name, version: "c".repeat(64), metadataVersion: "d".repeat(64) };
          remote = [updated, ...remote.slice(1)];
          return { ok: true, serverId: "server-a", session: updated };
        }
        throw new Error("unexpected operation");
      },
    },
  } as unknown as BackendPorts);
  useSessions.setState({
    executionBinding: binding, projectRoot: "sync-test", remoteServerId: binding.expectedServerId,
    remoteRecords: [], sessions: [], activeId: null, trashedSessions: [], trashLoaded: false,
  });
  try {
    const state = useSessions.getState();
    await state.refreshRemoteHistory();
    const editing = useSessions.getState().sessions[0];
    const trash = useSessions.getState().trashedSessions[0];
    assert.equal(editing.remoteMetadataVersion, original.metadataVersion);
    assert.equal(trash.sessionId, "trash");
    delay = true;
    remote = [{ ...original, name: "Delayed", version: "e".repeat(64) }, rows[1]];
    const stale = state.refreshRemoteHistory();
    const duplicate = state.refreshRemoteHistory();
    assert.equal(calls.length, 2);
    await state.renameSession(editing.id, "New title", editing);
    release();
    await Promise.all([stale, duplicate]);
    assert.equal(useSessions.getState().sessions[0].name, "New title");
    assert.equal(useSessions.getState().trashedSessions[0].tombstoneId, trash.tombstoneId);

    remote = [{ ...original, name: "Other device", version: "f".repeat(64), metadataVersion: "1".repeat(64) }];
    await state.renameSession(editing.id, "Stale edit", editing);
    assert.equal(useSessions.getState().sessions[0].name, "Other device");
    assert.deepEqual(useSessions.getState().trashedSessions, []);
    await assert.rejects(state.restoreTrashedSession(trash.tombstoneId, trash));
    assert.equal(calls.some((request) => request.operation === "restore"), false);
    assert.ok(calls.every((request) => request.expectedServerId === binding.expectedServerId));
    const beforeSwitch = useSessions.getState().sessions;
    delay = true;
    remote = [{ ...original, name: "Old workspace", version: "2".repeat(64) }];
    const pending = state.refreshRemoteHistory();
    useSessions.setState({ projectRoot: "another-workspace", sessions: [], remoteServerId: "server-b" });
    release();
    await pending;
    assert.deepEqual(useSessions.getState().sessions, []);
    assert.equal(useSessions.getState().remoteServerId, "server-b");
    assert.equal(beforeSwitch[0].name, "Other device");
  } finally {
    useSessions.setState(previous);
    resetBackendContainerForTests();
  }
});

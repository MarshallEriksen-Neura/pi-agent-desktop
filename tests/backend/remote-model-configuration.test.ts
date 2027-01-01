import assert from "node:assert/strict";
import test from "node:test";
import { remoteEnabledModels, remoteModelChanges, type RemoteModelSnapshot } from "../../src/lib/backend/ports/model-configuration";
import { configureBrowserBackend, resetBackendContainerForTests, type BackendPorts } from "../../src/lib/backend/composition/container";
import type { ExecutionBinding } from "../../src/lib/backend/ports/execution-target";
import { usePiModels } from "../../src/lib/pi/models";
import { usePiManagement } from "../../src/lib/pi/management";

test("remoteModelChanges emits only editable provider and model fields", () => {
  const before = { providers: {
    openai: {
      baseUrl: "https://old.example/v1",
      api: "openai-completions",
      apiKey: "remote-secret",
      headers: { Authorization: "Bearer hidden" },
      models: [{ id: "old", name: "Old", contextWindow: 1024, extra: "preserve" }],
    },
  } };
  const after = { providers: {
    openai: {
      baseUrl: "https://new.example/v1",
      api: "openai-responses",
      apiKey: "local-secret-must-not-cross",
      headers: { Authorization: "Bearer changed" },
      models: [{ id: "new", name: "New", maxTokens: 2048, extra: "drop-from-patch" }],
    },
  } };

  assert.deepEqual(remoteModelChanges(before, after), [
    { kind: "provider.edit", providerId: "openai", baseUrl: "https://new.example/v1", api: "openai-responses" },
    { kind: "model.remove", providerId: "openai", modelId: "old", modelType: "chat" },
    { kind: "model.edit", providerId: "openai", modelId: "new", modelType: "chat", fields: {
      name: "New", reasoning: null, thinkingLevelMap: null, input: null, contextWindow: null, maxTokens: 2048,
    } },
  ]);
});

test("SSH chat overrides send only changed fields, using null to restore Pi limits", () => {
  const current = { providers: { p: { modelOverrides: { m: {
    reasoning: true, contextWindow: 128000, headers: { key: "private" },
  } } } } };
  const changed = { providers: { p: { modelOverrides: { m: { reasoning: true, maxTokens: 32768 } } } } };
  assert.deepEqual(remoteModelChanges(current, changed), [{
    kind: "model.capabilities", providerId: "p", modelId: "m",
    fields: { contextWindow: null, maxTokens: 32768 },
  }]);
});

test("SSH chat vision overrides can force text and return to automatic input", () => {
  const auto = { providers: { p: {} } };
  const off = { providers: { p: { modelOverrides: { m: { input: ["text" as const] } } } } };
  const edit = { kind: "model.capabilities", providerId: "p", modelId: "m" };
  assert.deepEqual(remoteModelChanges(auto, off), [{ ...edit, fields: { input: ["text"] } }]);
  assert.deepEqual(remoteModelChanges(off, auto), [{ ...edit, fields: { input: null } }]);
});

test("SSH model diffs keep typed metadata and omit credentials", () => {
  const changes = remoteModelChanges({ providers: {} }, { providers: { custom: {
    models: [{ id: "paint", api: "openrouter-images", type: "image", output: ["image"], headers: { secret: "hidden" } },
      { id: "judge", api: "system-one", type: "classifier" }],
    imageModelOverrides: { art: { name: "Art" } },
    classifierModelOverrides: { score: { input: ["text", "image"] } },
  } } });
  assert.equal(changes.filter((c) => c.kind === "model.override").length, 2);
  assert.ok(changes.some((c) => c.kind === "model.edit" && c.fields.type === "image" && c.fields.api === "openrouter-images"));
  assert.doesNotMatch(JSON.stringify(changes), /secret|hidden/);
});

test("remote chat selection follows project settings and the active agent directory", () => {
  const global = ["global/model"];
  const project = ["project/model"];
  const snapshot: RemoteModelSnapshot = {
    scope: "global", stateToken: "initial", data: { providers: {} },
    enabledModels: { global, project: null },
  };
  assert.deepEqual(remoteEnabledModels(snapshot), global);
  assert.deepEqual(remoteEnabledModels({ ...snapshot, enabledModels: { global, project } }), project);
  assert.equal(remoteEnabledModels({ ...snapshot, projectAgent: { enabledModels: null } }), null);
  assert.deepEqual(remoteEnabledModels({ ...snapshot, projectAgent: { enabledModels: project } }), project);
  assert.deepEqual(remoteEnabledModels({ ...snapshot, enabledModels: { global, project: [] } }), []);
  assert.equal(remoteEnabledModels(snapshot, { scope: "global", models: null }), null);
  assert.deepEqual(remoteEnabledModels(snapshot, { scope: "project", models: [] }), []);
  assert.equal(remoteEnabledModels({ ...snapshot, enabledModels: { global, project } },
    { scope: "global", models: null }), project);
  assert.equal(remoteEnabledModels({ ...snapshot, projectAgent: { enabledModels: project } },
    { scope: "global", models: [] }), project);
});

test("SSH model remounts reuse only fresh same-account snapshots and ignore stale refreshes after a toggle", async (t) => {
  const binding = { kind: "ssh", profileId: "cache", profileRevision: 2, hostAlias: "host",
    remoteCwd: "/work", launcherProtocolVersion: 1, expectedServerId: "first" } as const;
  const previous = usePiModels.getState();
  const management = usePiManagement.getState();
  const reads: string[] = [];
  const snapshot: RemoteModelSnapshot = { scope: "global", stateToken: "initial",
    data: { providers: {} }, enabledModels: { global: ["p/a"], project: null } };
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  usePiManagement.setState({ markDirty: () => {} });
  configureBrowserBackend({
    piConfiguration: {},
    createPiManagement: () => ({}),
    createModelConfiguration: () => ({ kind: "ssh", port: {
      read: async (scope: string) => {
        reads.push(scope);
        if (reads.length === 2) await held;
        return { ...snapshot, scope };
      },
      setEnabled: async () => ({ ...snapshot, stateToken: "saved", enabledModels: { global: ["p/b"], project: null } }),
    } }),
  } as unknown as BackendPorts);
  try {
    const { load, setRemoteEnabledModels } = previous;
    const mount = { preferCached: true };
    await load(binding, "global", mount);
    await load({ ...binding, remoteTaskId: "other" }, "global", mount);
    assert.equal(reads.length, 1);
    now += 60_001;
    const refresh = load(binding, "global", mount);
    assert.equal(reads.length, 2);
    assert.equal(usePiModels.getState().loaded, true);
    assert.equal(usePiModels.getState().data, snapshot.data);
    await setRemoteEnabledModels("global", ["p/b"]);
    release();
    await refresh;
    assert.equal(usePiModels.getState().remoteSnapshot?.stateToken, "saved");
    await load(binding, "global", mount);
    assert.equal(reads.length, 2);
    await load(binding, "global");
    await load(binding, "project", mount);
    await load({ ...binding, expectedServerId: "second" }, "project", mount);
    await load({ ...binding, remoteCwd: "/other" }, "project", mount);
    await load({ ...binding, profileRevision: 3 }, "project", mount);
    assert.deepEqual(reads, ["global", "global", "global", "project", "project", "project", "project"]);
  } finally {
    release();
    usePiModels.setState(previous, true);
    usePiManagement.setState(management, true);
    resetBackendContainerForTests();
  }
});

test("SSH model selections update immediately, coalesce and roll back to the last saved list", async () => {
  const binding: ExecutionBinding = {
    kind: "ssh", profileId: "test", profileRevision: 1, hostAlias: "test",
    remoteCwd: "/project", launcherProtocolVersion: 1,
  };
  let snapshot: RemoteModelSnapshot = {
    scope: "project", stateToken: "initial", data: { providers: {} },
    enabledModels: { global: null, project: null },
  };
  const writes: Array<{ token: string; models: string[] }> = [];
  let releaseFirstWrite!: () => void;
  const firstWrite = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
  const previousModels = usePiModels.getState();
  const previousManagement = usePiManagement.getState();
  usePiManagement.setState({ markDirty: () => {} });
  configureBrowserBackend({
    createPiManagement: () => ({}),
    createModelConfiguration: () => ({
      kind: "ssh",
      port: {
        read: async () => snapshot,
        setEnabled: async (_scope: string, token: string, models: string[]) => {
          writes.push({ token, models });
          if (writes.length === 1) await firstWrite;
          if (writes.length === 3) throw new Error("configurationChanged");
          snapshot = { ...snapshot, stateToken: String(writes.length),
            enabledModels: { global: null, project: models } };
          return snapshot;
        },
      },
    }),
  } as unknown as BackendPorts);

  try {
    await usePiModels.getState().load(binding, "project");
    const { setRemoteEnabledModels } = usePiModels.getState();
    const first = setRemoteEnabledModels("project", ["p/a"]);
    await Promise.resolve();
    assert.equal(writes.length, 1);
    const second = setRemoteEnabledModels("project", ["p/a", "p/b"]);
    const third = setRemoteEnabledModels("project", ["p/b"]);
    assert.deepEqual(usePiModels.getState().pendingEnabledModels?.models, ["p/b"]);
    assert.equal(usePiModels.getState().busy, false);
    assert.equal(writes.length, 1);

    releaseFirstWrite();
    await Promise.all([first, second, third]);
    assert.deepEqual(writes, [
      { token: "initial", models: ["p/a"] },
      { token: "1", models: ["p/b"] },
    ]);
    assert.deepEqual(usePiModels.getState().remoteSnapshot?.enabledModels.project, ["p/b"]);

    await setRemoteEnabledModels("project", []);
    assert.equal(usePiModels.getState().pendingEnabledModels, null);
    assert.deepEqual(usePiModels.getState().remoteSnapshot?.enabledModels.project, ["p/b"]);
    assert.match(usePiModels.getState().lastError ?? "", /configurationChanged/);
  } finally {
    releaseFirstWrite();
    usePiModels.setState(previousModels, true);
    usePiManagement.setState(previousManagement, true);
    resetBackendContainerForTests();
  }
});


test("remote mutations distinguish identical chat, image and classifier IDs in either order", () => {
  const chat = { id: "same", name: "A" };
  const image = { id: "same", type: "image" as const, api: "openrouter-images" };
  const judge = { id: "same", type: "classifier" as const, api: "typesafe-system-one" };
  for (const models of [[chat, image, judge], [judge, image, chat]]) {
    const before = { providers: { p: { models } } };
    const changes = remoteModelChanges(before, { providers: { p: { models: [judge, { ...chat, name: "B" }] } } });
    assert.deepEqual(changes.map((c) => [c.kind, "modelType" in c && c.modelType]), [["model.remove", "image"], ["model.edit", "chat"]]);
  }
});

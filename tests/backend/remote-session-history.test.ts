import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteSessionSummary } from "../../src/lib/backend/ports/remote-profiles";
import { chooseRemoteWorkspace, fetchRemoteHistory, mergeRemoteHistory, remoteHistoryRequest, reconcileRemoteHistory, type SshBinding } from "../../src/lib/pi/remote-session-history";
import type { ChatSessionMeta } from "../../src/lib/pi/sessions";
import { configureBrowserBackend, resetBackendContainerForTests, type BackendPorts } from "../../src/lib/backend/composition/container";
import type { RemoteSessionsRequest } from "../../src/lib/backend/ports/remote-profiles";

const profile = (profileId: string): SshBinding => ({
  kind: "ssh",
  profileId,
  profileRevision: 1,
  hostAlias: profileId + "-alias",
  remoteCwd: "/srv/project",
  launcherProtocolVersion: 1,
});

const session: RemoteSessionSummary = {
  id: "session-1",
  name: "Renamed on the server",
  preview: "Continue building",
  createdAt: 10,
  updatedAt: 20,
  busy: true,
  taskId: "t-111111111111",
};

test("a new computer discovers the same Pi session through a different SSH alias", () => {
  const [first] = mergeRemoteHistory([], [session], "server", "first-scope", profile("first"));
  const [second] = mergeRemoteHistory([], [session], "server", "second-scope", profile("second"));
  assert.equal(second.authoritySessionId, first.authoritySessionId);
  assert.equal(second.remoteServerId, first.remoteServerId);
  assert.notEqual(second.id, first.id);
  assert.equal(second.remoteBusy, true);
  assert.equal(second.executionBinding?.kind, "ssh");
  assert.equal(second.executionBinding?.profileId, "second");
  assert.equal(second.executionBinding?.expectedServerId, "server");
  assert.equal(second.executionBinding?.remoteTaskId, null);
});

test("unnamed SSH records do not displace recovered titles or revive legacy placeholders", () => {
  const merge = (cached: ChatSessionMeta[], rows: RemoteSessionSummary[]) =>
    mergeRemoteHistory(cached, rows, "server", "scope", profile("first"))[0];
  const legacy = { ...session, name: "Pi session" };
  const unnamed = merge([], [legacy]);
  assert.equal(unnamed.name, "");
  assert.equal(unnamed.preview, session.preview);
  const recovered = { ...unnamed, name: "First question" };
  assert.equal(merge([recovered], [legacy]).name, recovered.name);
  assert.equal(merge([recovered], [{ ...session, name: "" }]).name, recovered.name);
  assert.equal(merge([recovered], [session]).name, session.name);
  assert.equal(merge([recovered], [{ ...legacy, nameSource: "metadata" }]).name, legacy.name);
  const stale = { ...unnamed, name: legacy.name };
  assert.equal(merge([stale], [legacy]).name, "");
  assert.equal(merge([stale], []).name, "");
});

test("the server updates a legacy cached row and suppresses centrally trashed history", () => {
  const cached: ChatSessionMeta = {
    id: "local-cache-id",
    name: "Old title",
    sessionPath: "/home/user/session.jsonl",
    preview: "",
    projectRoot: "scope",
    createdAt: 12,
    updatedAt: 30,
    authoritySessionId: session.id,
    executionBinding: profile("first"),
  };
  const [merged] = mergeRemoteHistory([cached], [session], "server", "scope", profile("first"));
  assert.equal(merged.id, cached.id);
  assert.equal(merged.name, session.name);
  assert.equal(merged.updatedAt, session.updatedAt);
  assert.deepEqual(mergeRemoteHistory([cached], [{ ...session, trashed: true }], "server", "scope", profile("first")), []);
});

test("reusing an SSH profile for a different server never reuses the earlier native cache", () => {
  const previous = mergeRemoteHistory([], [session], "previous", "scope", profile("first"));
  const [current] = mergeRemoteHistory(previous, [session], "other", "scope", profile("first"));
  assert.notEqual(current.id, previous[0].id);
  assert.equal(current.remoteServerId, "other");
  assert.equal(current.sessionPath, "");
});

test("connecting to a remote host prioritizes unfinished work and preserves the project already on screen", () => {
  const projects = [
    { cwd: "/srv/recent", updatedAt: 34 },
    { cwd: "/srv/working", updatedAt: 31, busyTaskCount: 1 },
  ];
  assert.equal(chooseRemoteWorkspace(projects, undefined, "/srv/local-recent", "/home/user"), "/srv/working");
  assert.equal(chooseRemoteWorkspace(projects, "/srv/current", undefined, "/home/user"), "/srv/current");
  assert.equal(chooseRemoteWorkspace([], undefined, "/srv/local-recent", "/home/user"), "/srv/local-recent");
});

test("an unchanged delta keeps the row identities and only removes entries explicitly dropped", () => {
  const first = { ...session, version: "a".repeat(64), metadataVersion: "b".repeat(64) };
  const second = { ...first, id: "second" };
  const third = { ...first, id: "third" };
  const rows = [first, second, third];
  const request = remoteHistoryRequest("/srv/project", "server", rows);
  assert.equal(request.operation, "sync");
  if (request.operation !== "sync") return;
  assert.deepEqual(request.known, rows.map(({ id, version }) => ({ id, version })));
  const changed = { ...second, version: "c".repeat(64), trashed: true };
  const result = reconcileRemoteHistory(rows, { ok: true, serverId: "server", changes: [changed], removedIds: [third.id] });
  assert.deepEqual(result, [first, changed]);
  assert.equal(result[0], first);
  assert.deepEqual(remoteHistoryRequest("/srv/project", "server", [session]), {
    operation: "sync", cwd: "/srv/project", expectedServerId: "server", known: [],
  });
});

test("history recovers from a legacy list without keeping rows absent from a full sync", async () => {
  const row = { ...session, version: "1".repeat(64), metadataVersion: "2".repeat(64) };
  configureBrowserBackend({
    remoteProfiles: {
      remoteSessions: async (_id: string, _revision: number, request: RemoteSessionsRequest) => {
        assert.equal(request.operation, "sync");
        assert.deepEqual(request.known, []);
        return { ok: true, serverId: "server", changes: [row], removedIds: [] };
      },
    },
  } as unknown as BackendPorts);
  try {
    const snapshot = await fetchRemoteHistory(profile("first"), "server", [session, { ...session, id: "gone" }]);
    assert.deepEqual(snapshot?.records, [row]);
  } finally {
    resetBackendContainerForTests();
  }
});

test("missing remote rows retain their local copy without retaining a stale write token", () => {
  const [cached] = mergeRemoteHistory([], [{ ...session, metadataVersion: "a".repeat(64) }], "server", "scope", profile("first"));
  const [retained] = mergeRemoteHistory([cached], [], "server", "scope", profile("first"));
  assert.equal(retained.id, cached.id);
  assert.equal(retained.remoteMetadataVersion, undefined);
  assert.equal(retained.remoteBusy, false);
  assert.deepEqual(mergeRemoteHistory([cached], [], "other", "scope", profile("first")), []);
});

test("opening history confirms launcher support before recommending an upgrade", async () => {
  let supported = true;
  let attempts = 0;
  configureBrowserBackend({
    remoteProfiles: {
      capabilities: async () => ({
        supportsCapabilityQuery: true, capabilities: supported ? ["pi-remote-sessions-v1"] : [],
      }),
      remoteSessions: async (_id: string, _revision: number, request: RemoteSessionsRequest) => {
        if (request.operation === "sync") return { ok: true, serverId: "server", changes: [], removedIds: [] };
        if (++attempts !== 2) throw "remoteSessionsUnsupported";
        return { ok: true, serverId: "server", sessions: [] };
      },
    },
  } as unknown as BackendPorts);
  try {
    const open = () => fetchRemoteHistory(profile("first"), undefined, undefined);
    assert.equal((await open())?.incremental, true);
    assert.equal(attempts, 2);
    await assert.rejects(open(), /remoteSessionsUnavailable/);
    assert.equal(attempts, 4);
    supported = false;
    await assert.rejects(open(), (error) => error === "remoteSessionsUnsupported");
    assert.equal(attempts, 5);
  } finally {
    resetBackendContainerForTests();
  }
});

test("the first sync learns the server identity and only falls back for unsupported launchers", async () => {
  const calls: RemoteSessionsRequest[] = [];
  let failure = "remoteSessionsUnsupported";
  configureBrowserBackend({
    remoteProfiles: {
      remoteSessions: async (_profile: string, _revision: number, request: RemoteSessionsRequest) => {
        calls.push(request);
        if (request.operation === "list") return { ok: true, serverId: "server", sessions: [session] };
        throw new Error(failure);
      },
    },
  } as unknown as BackendPorts);
  try {
    const legacy = await fetchRemoteHistory(profile("first"), undefined, undefined);
    assert.deepEqual(legacy?.records, [session]);
    assert.equal(legacy?.incremental, false);
    assert.deepEqual(calls[1], { operation: "sync", cwd: "/srv/project", expectedServerId: "server", known: [] });
    failure = "remoteSessionsTransport";
    await assert.rejects(fetchRemoteHistory(profile("first"), "server", undefined), /remoteSessionsTransport/);
    assert.equal(calls.length, 3);
  } finally {
    resetBackendContainerForTests();
  }
});

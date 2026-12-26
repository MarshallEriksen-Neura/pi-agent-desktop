import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionBinding } from "../../src/lib/backend/ports/execution-target";
import type { RemoteTaskControlReply, RemoteTaskControlRequest } from "../../src/lib/backend/ports/remote-profiles";
import {
  controllerForCommand,
  useRemoteTaskControl,
  watchRemoteTaskControl,
} from "../../src/lib/pi/remote-task-control";

const binding: ExecutionBinding = {
  kind: "ssh",
  profileId: "work",
  profileRevision: 1,
  hostAlias: "work-host",
  remoteCwd: "/srv/work",
  launcherProtocolVersion: 1,
  remoteTaskId: "t-000000000001",
  expectedServerId: "bedc86ef-4b3f-45e5-abd1-d847e67a9bf2",
};

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("a second desktop can read without a lease and must take over before sending", async () => {
  let owner: string | null = null;
  const request = async ({ operation, controllerId }: RemoteTaskControlRequest): Promise<RemoteTaskControlReply> => {
    if ((operation === "acquire" && owner === null) || operation === "takeover") owner = controllerId;
    if (operation === "release" && owner === controllerId) owner = null;
    return {
      ok: true, owned: owner === controllerId, occupied: owner !== null,
      expiresAt: owner ? Date.now() + 45_000 : null, remainingMs: owner ? 45_000 : 0,
    };
  };
  const first = watchRemoteTaskControl("desktop-a", binding, request)!;
  const second = watchRemoteTaskControl("desktop-b", binding, request)!;
  try {
    await tick();
    assert.equal(useRemoteTaskControl.getState().tasks["desktop-a"], "owned");
    assert.equal(useRemoteTaskControl.getState().tasks["desktop-b"], "occupied");
    assert.equal(controllerForCommand(second, "get_entries"), undefined);
    assert.throws(() => controllerForCommand(second, "extension_ui_response"), /taskControlRequired/);

    await second.takeControl(true);
    assert.equal(controllerForCommand(second, "prompt"), owner);
    first.onDenied();
    await tick();
    assert.equal(useRemoteTaskControl.getState().tasks["desktop-a"], "occupied");
    assert.throws(() => controllerForCommand(first, "abort"), /taskControlRequired/);
  } finally {
    first.close();
    second.close();
    await tick();
  }
  assert.equal(owner, null);
  assert.deepEqual(useRemoteTaskControl.getState().tasks, {});
});

test("disconnect during acquisition releases a claim whose acknowledgement arrives late", async () => {
  let reply!: (value: RemoteTaskControlReply) => void;
  const calls: RemoteTaskControlRequest[] = [];
  const control = watchRemoteTaskControl("disconnect-during-claim", binding, (request) => {
    calls.push(request);
    if (request.operation === "acquire") return new Promise((resolve) => { reply = resolve; });
    return Promise.resolve({ ok: true, owned: false, occupied: false, expiresAt: null, remainingMs: 0 });
  })!;
  await tick();
  control.close();
  reply({ ok: true, owned: true, occupied: true, expiresAt: Date.now() + 45_000, remainingMs: 45_000 });
  await tick();
  assert.deepEqual(calls.map((request) => request.operation), ["acquire", "release"]);
  assert.equal(calls[0].controllerId, calls[1].controllerId);
  assert.equal(useRemoteTaskControl.getState().tasks["disconnect-during-claim"], undefined);
});

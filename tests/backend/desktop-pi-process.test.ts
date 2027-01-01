import assert from "node:assert/strict";
import test from "node:test";

import {
  DesktopPiProcessPort,
  type DesktopPiProcessDependencies,
} from "../../src/lib/backend/desktop/pi-process";
import type { ExecutionBinding } from "../../src/lib/backend/ports/execution-target";
import { PiClient } from "../../src/lib/pi/client";
import { PiInputTooLargeError } from "../../src/lib/backend/ports/pi-process";
import { takeRemoteTaskControl, useRemoteTaskControl } from "../../src/lib/pi/remote-task-control";
import type { RemoteTaskControlRequest } from "../../src/lib/backend/ports/remote-profiles";

interface InvokeCall {
  command: string;
  args?: Record<string, unknown>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class FakeDesktopBackend {
  readonly calls: InvokeCall[] = [];
  private readonly handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
  startResult: Promise<{ generation: number; targetId: string }> = Promise.resolve({
    generation: 1,
    targetId: "local",
  });
  failNextPiSend = false;

  readonly dependencies: DesktopPiProcessDependencies = {
    listen: async (event, handler) => {
      const handlers = this.handlers.get(event) ?? new Set();
      handlers.add(handler);
      this.handlers.set(event, handlers);
      return () => handlers.delete(handler);
    },
    invoke: async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
      this.calls.push({ command, args });
      if (command === "pi_start") return (await this.startResult) as T;
      if (command === "pi_send" && this.failNextPiSend) {
        this.failNextPiSend = false;
        throw new Error("ambiguous remote failure");
      }
      return undefined as T;
    },
  };

  emit(event: string, payload: unknown): void {
    this.handlers.get(event)?.forEach((handler) => handler({ payload }));
  }

  listenerCount(): number {
    return [...this.handlers.values()].reduce((count, handlers) => count + handlers.size, 0);
  }

  async waitForCall(command: string): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (this.calls.some((call) => call.command === command)) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`timed out waiting for ${command}`);
  }
}

const REMOTE_BINDING: ExecutionBinding = {
  kind: "ssh",
  profileId: "work",
  profileRevision: 4,
  hostAlias: "work-host",
  remoteCwd: "/srv/work",
  launcherProtocolVersion: 1,
};

test("desktop forwards image prompts beyond the former byte limits without truncation", async () => {
  const backend = new FakeDesktopBackend();
  const port = new DesktopPiProcessPort("media", undefined, backend.dependencies);
  await port.start();
  try {
    const data = "A".repeat(37 * 1024 * 1024);
    await port.send({ type: "prompt", message: "看图", images: [{ type: "image", mimeType: "image/png", data }] });
    const line = backend.calls.find(call => call.command === "pi_send")?.args?.line;
    const sent = JSON.parse(String(line));
    assert.equal(sent.images[0].data.length, data.length);
    assert.ok(sent.images[0].data === data);
    assert.equal(sent.message, "看图");
  } finally {
    await port.stop();
  }
});

test("desktop recognizes an input limit rejection from an older Pi bridge", async () => {
  const backend = new FakeDesktopBackend();
  const port = new DesktopPiProcessPort("media", undefined, {
    ...backend.dependencies,
    invoke: async <T>(command: string, args?: Record<string, unknown>) => {
      if (command === "pi_send") throw new Error("write to pi failed: process input exceeded 1048576 bytes");
      return backend.dependencies.invoke<T>(command, args);
    },
  });
  await port.start();
  try {
    await assert.rejects(port.send({ type: "prompt", message: "test" }),
      (error) => error instanceof PiInputTooLargeError && error.limitBytes === 1048576);
  } finally {
    await port.stop();
  }
});

test("local startup waits for thinking settings, attached SSH starts immediately and reattach skips preparation", async () => {
  const backend = new FakeDesktopBackend();
  const gate = deferred<boolean>();
  const started = deferred<void>();
  let count = 0;
  const dependencies = { ...backend.dependencies, prepareThinking: () => {
    count++;
    started.resolve();
    return gate.promise;
  } };
  const port = new DesktopPiProcessPort("auto", undefined, dependencies);
  const start = port.start();
  await started.promise;
  assert.equal(backend.calls.length, 0);
  gate.resolve(true);
  await start;
  assert.equal(backend.calls[0].command, "pi_start");
  await port.stop();
  backend.startResult = Promise.resolve({ generation: 2, targetId: "ssh:work" });
  const attached = new DesktopPiProcessPort("attached", REMOTE_BINDING, dependencies);
  await attached.start();
  await attached.stop();
  const remote = new DesktopPiProcessPort("reattach", { ...REMOTE_BINDING, kind: "ssh", remoteTaskId: "task" }, dependencies);
  await remote.start();
  await remote.stop();
  assert.equal(count, 1);
});

test("desktop Pi process buffers startup events and filters stale identities", async () => {
  const backend = new FakeDesktopBackend();
  const started = deferred<{ generation: number; targetId: string }>();
  backend.startResult = started.promise;
  const process = new DesktopPiProcessPort("task-a", REMOTE_BINDING, backend.dependencies);
  const lines: string[] = [];
  const exits: Array<number | null> = [];
  process.onLine((line) => lines.push(line));
  process.onExit((exit) => exits.push(exit.code));

  const start = process.start({ cwd: "/srv/work", executionBinding: REMOTE_BINDING });
  await backend.waitForCall("pi_start");
  backend.emit("pi://line", {
    taskId: "task-a",
    generation: 7,
    targetId: "ssh:work",
    line: "accepted-before-start-response",
  });
  backend.emit("pi://line", {
    taskId: "task-a",
    generation: 6,
    targetId: "ssh:work",
    line: "stale-generation",
  });
  backend.emit("pi://line", {
    taskId: "task-a",
    generation: 7,
    targetId: "ssh:other",
    line: "stale-target",
  });
  started.resolve({ generation: 7, targetId: "ssh:work" });
  await start;

  assert.deepEqual(lines, ["accepted-before-start-response"]);
  backend.emit("pi://exit", {
    taskId: "task-a",
    generation: 6,
    targetId: "ssh:work",
    code: 1,
  });
  assert.deepEqual(exits, []);
  backend.emit("pi://exit", {
    taskId: "task-a",
    generation: 7,
    targetId: "ssh:work",
    code: 23,
  });
  assert.deepEqual(exits, [23]);
  assert.equal(backend.listenerCount(), 0);
  await assert.rejects(process.send({ type: "abort" }), /Pi is not running/);
});

test("desktop Pi process sends and stops with the active generation and target", async () => {
  const backend = new FakeDesktopBackend();
  backend.startResult = Promise.resolve({ generation: 12, targetId: "ssh:work" });
  const process = new DesktopPiProcessPort("task-b", REMOTE_BINDING, backend.dependencies);

  await process.start({ executionBinding: REMOTE_BINDING });
  await process.send({ type: "abort" });
  await process.stop();

  const send = backend.calls.find((call) => call.command === "pi_send");
  assert.deepEqual(send?.args, {
    taskId: "task-b",
    line: JSON.stringify({ type: "abort" }),
    expectedGeneration: 12,
    expectedTargetId: "ssh:work",
    // Null on an attached target: the write either reaches pi's stdin or throws, so
    // there is no ambiguous middle state for a key to protect against. A detached
    // binding — one carrying a remoteTaskId — is what mints one.
    idempotencyKey: null,
  });
  const stop = backend.calls.find((call) => call.command === "pi_stop");
  assert.deepEqual(stop?.args, {
    taskId: "task-b",
    expectedGeneration: 12,
    expectedTargetId: "ssh:work",
  });
  assert.equal(backend.listenerCount(), 0);
});

test("desktop Pi process cancels a delayed start and stops the late process", async () => {
  const backend = new FakeDesktopBackend();
  const started = deferred<{ generation: number; targetId: string }>();
  backend.startResult = started.promise;
  const process = new DesktopPiProcessPort("task-c", undefined, backend.dependencies);

  const start = process.start();
  await backend.waitForCall("pi_start");
  const stop = process.stop();
  started.resolve({ generation: 19, targetId: "local" });

  await Promise.all([
    assert.rejects(start, /Pi start was cancelled/),
    stop,
  ]);
  const stopCalls = backend.calls.filter((call) => call.command === "pi_stop");
  assert.deepEqual(stopCalls.map((call) => call.args), [
    {
      taskId: "task-c",
      expectedGeneration: 19,
      expectedTargetId: "local",
    },
  ]);
  assert.equal(backend.listenerCount(), 0);
});

test("desktop Pi process rejects and cleans up an unexpected start target", async () => {
  const backend = new FakeDesktopBackend();
  backend.startResult = Promise.resolve({ generation: 31, targetId: "local" });
  const process = new DesktopPiProcessPort("task-d", REMOTE_BINDING, backend.dependencies);

  await assert.rejects(
    process.start({ executionBinding: REMOTE_BINDING }),
    /Pi started on unexpected target local/,
  );
  const stop = backend.calls.find((call) => call.command === "pi_stop");
  assert.deepEqual(stop?.args, {
    taskId: "task-d",
    expectedGeneration: 31,
    expectedTargetId: "local",
  });
  assert.equal(backend.listenerCount(), 0);
});

/**
 * A detached remote target is the one case where the child is not pi.
 *
 * `--attach` is read-only, so its stdout is a stream of frames wrapping journal records
 * and its input has to go out through a separate `--send`. The adapter is the only place
 * that knows this; everything downstream still receives pi lines.
 */
const DETACHED: ExecutionBinding = {
  kind: "ssh",
  profileId: "work",
  profileRevision: 3,
  hostAlias: "build-host",
  remoteCwd: "/srv/app",
  launcherProtocolVersion: 1,
  remoteTaskId: "t-0000000a0001",
};

const frame = (value: Record<string, unknown>) => JSON.stringify(value);

async function startedDetached(attachAfter?: number) {
  const backend = new FakeDesktopBackend();
  backend.startResult = Promise.resolve({ generation: 7, targetId: "ssh:work" });
  const port = new DesktopPiProcessPort("task-d", DETACHED, backend.dependencies);
  const lines: string[] = [];
  const diagnostics: string[] = [];
  const exits: Array<{ code: number | null; detachReason?: string }> = [];
  let resets = 0;
  port.onLine((line) => lines.push(line));
  port.onStderr((line) => diagnostics.push(line));
  port.onExit((exit) => exits.push(exit));
  port.onTranscriptReset(() => {
    resets += 1;
  });
  await port.start({ executionBinding: DETACHED, attachAfter });
  const push = (payload: Record<string, unknown>) =>
    backend.emit("pi://line", {
      taskId: "task-d",
      generation: 7,
      targetId: "ssh:work",
      line: frame(payload),
    });
  return { backend, port, lines, diagnostics, exits, push, resets: () => resets };
}

test("attach frames are unwrapped into pi lines and the cursor advances", async () => {
  const harness = await startedDetached();
  const start = harness.backend.calls.find((call) => call.command === "pi_start");
  // The cursor travels as its own argument: it is the caller's, and deriving it from
  // `generation` would break replay, since every reattach is a new generation against
  // the same remote task.
  assert.equal(start?.args?.attachAfter, null);

  harness.push({
    type: "attached",
    remoteTaskId: "t-0000000a0001",
    state: "running",
    after: null,
    baseSequence: 1,
    nextSequence: 1,
    snapshotRequired: false,
    pid: 40213,
    supervisorPid: 40199,
  });
  // The handshake is not pi output, so nothing reaches the chat pipeline from it.
  assert.deepEqual(harness.lines, []);

  harness.push({ type: "event", sequence: 1, ts: 1, stream: "stdout", data: '{"type":"ready"}' });
  harness.push({ type: "event", sequence: 2, ts: 2, stream: "stderr", data: "boot diagnostic" });
  harness.push({ type: "event", sequence: 3, ts: 3, stream: "control", event: "started" });
  assert.deepEqual(harness.lines, ['{"type":"ready"}']);
  assert.deepEqual(harness.diagnostics, ["boot diagnostic"]);
  // Control records are launcher bookkeeping, not pi output — but they still move the
  // cursor, or a reattach would replay them forever.
  assert.equal(harness.port.appliedSequence, 3);
});

test("a detached send carries an idempotency key and a fresh one each time", async () => {
  const harness = await startedDetached();
  await harness.port.send({ type: "prompt", message: "one" } as never);
  await harness.port.send({ type: "prompt", message: "two" } as never);
  const sends = harness.backend.calls.filter((call) => call.command === "pi_send");
  const keys = sends.map((call) => call.args?.idempotencyKey as string);
  assert.equal(keys.length, 2);
  for (const key of keys) assert.match(key, /^k-[a-z0-9]{1,8}-\d+$/);
  // Two calls are two messages. Reusing one key across them would make the launcher
  // refuse the second as a conflict, or worse, silently swallow it as a duplicate.
  assert.notEqual(keys[0], keys[1]);
});

test("a detached correlated retry reuses its launcher idempotency key", async () => {
  const harness = await startedDetached();
  const command = { type: "prompt", id: "req-retry", message: "once" } as never;
  harness.backend.failNextPiSend = true;
  await assert.rejects(() => harness.port.send(command), /ambiguous remote failure/);
  await harness.port.send(command);

  const sends = harness.backend.calls.filter((call) => call.command === "pi_send");
  assert.equal(sends.length, 2);
  assert.equal(
    sends[1].args?.idempotencyKey,
    sends[0].args?.idempotencyKey,
    "the retry must prove to the launcher that it is the same logical message"
  );
});

test("a detached correlated key survives reattach to the same remote task", async () => {
  const harness = await startedDetached();
  const command = { type: "prompt", id: "req-reattach", message: "once" } as never;
  harness.backend.failNextPiSend = true;
  await assert.rejects(() => harness.port.send(command), /ambiguous remote failure/);
  const first = harness.backend.calls.find((call) => call.command === "pi_send");

  harness.push({ type: "detached", reason: "caughtUp", exitCode: 0, nextSequence: 1 });
  harness.backend.startResult = Promise.resolve({ generation: 8, targetId: "ssh:work" });
  await harness.port.start({ cwd: "/srv/app", executionBinding: DETACHED, attachAfter: 1 });
  await harness.port.send(command);

  const sends = harness.backend.calls.filter((call) => call.command === "pi_send");
  assert.equal(sends.length, 2);
  assert.equal(sends[1].args?.idempotencyKey, first?.args?.idempotencyKey);
});

test("a detached correlated key is cleared when the remote task identity changes", async () => {
  const harness = await startedDetached();
  const command = { type: "prompt", id: "req-replaced", message: "once" } as never;
  harness.backend.failNextPiSend = true;
  await assert.rejects(() => harness.port.send(command), /ambiguous remote failure/);
  const first = harness.backend.calls.find((call) => call.command === "pi_send");

  const replacement = { ...DETACHED, remoteTaskId: "t-0000000a0002" };
  harness.push({ type: "detached", reason: "taskExited", exitCode: 0, nextSequence: 1 });
  harness.backend.startResult = Promise.resolve({ generation: 8, targetId: "ssh:work" });
  await harness.port.start({ cwd: "/srv/app", executionBinding: replacement, attachAfter: 1 });
  await harness.port.send(command);

  const sends = harness.backend.calls.filter((call) => call.command === "pi_send");
  assert.equal(sends.length, 2);
  assert.notEqual(sends[1].args?.idempotencyKey, first?.args?.idempotencyKey);
});

test("a detached correlated key survives transport success until Pi responds", async () => {
  const harness = await startedDetached();
  const command = { type: "prompt", id: "req-timeout", message: "once" } as never;

  await harness.port.send(command);
  await harness.port.send(command);
  let sends = harness.backend.calls.filter((call) => call.command === "pi_send");
  assert.equal(sends[1].args?.idempotencyKey, sends[0].args?.idempotencyKey);

  harness.push({
    type: "event",
    sequence: 1,
    ts: 1,
    stream: "stdout",
    data: '{"type":"response","id":"req-timeout","success":false}',
  });
  await harness.port.send(command);
  sends = harness.backend.calls.filter((call) => call.command === "pi_send");
  assert.notEqual(
    sends[2].args?.idempotencyKey,
    sends[1].args?.idempotencyKey,
    "an explicit Pi response settles the delivery identity"
  );
});

test("detached journal output and a late prompt response survive the advisory deadline", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = await startedDetached();
  const client = new PiClient("task-d", harness.port);
  let deadlines = 0;
  const pending = client.request(
    { type: "prompt", id: "prompt-msg-delayed-ssh", message: "deliver once" },
    15_000,
    { onTimeout: () => { deadlines += 1; } },
  );
  harness.push({
    type: "event", sequence: 1, ts: 1, stream: "stdout",
    data: '{"type":"agent_start"}',
  });
  harness.push({
    type: "event", sequence: 2, ts: 2, stream: "stdout",
    data: '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"working"}}',
  });
  context.mock.timers.tick(15_001);
  assert.equal(deadlines, 1);
  assert.equal(harness.lines.length, 2, "journal output keeps flowing while the ACK is pending");
  assert.equal(
    harness.backend.calls.filter((call) => call.command === "pi_send").length, 1,
    "the deadline cannot submit the prompt again",
  );
  harness.push({
    type: "event", sequence: 3, ts: 3, stream: "stdout",
    data: '{"type":"response","command":"prompt","id":"prompt-msg-delayed-ssh","success":false,"error":"preflight refused"}',
  });
  const response = await pending;
  assert.equal(response.success, false, "journal activity never replaces the correlated response");
  assert.equal(response.error, "preflight refused");
  await client.stop();
});

test("only taskExited reports pi's own exit code", async () => {
  for (const [reason, exitCode, expected] of [
    ["taskExited", 0, 0],
    ["caughtUp", 0, null],
    ["taskGone", null, null],
  ] as const) {
    const harness = await startedDetached();
    harness.push({ type: "detached", reason, exitCode, nextSequence: 5 });
    assert.deepEqual(harness.exits, [{ code: expected, detachReason: reason }], reason);
  }
});

test("a gap and a stale cursor both ask the caller to discard its transcript", async () => {
  const gapped = await startedDetached(41);
  gapped.push({ type: "event", sequence: 42, ts: 1, stream: "stdout", data: "kept" });
  gapped.push({ type: "gap", fromSequence: 43, toSequence: 900 });
  assert.equal(gapped.resets(), 1);
  // The cursor jumps the hole: resuming from before it would re-request records that no
  // longer exist.
  assert.equal(gapped.port.appliedSequence, 900);

  const stale = await startedDetached(41);
  stale.push({
    type: "attached",
    remoteTaskId: "t-0000000a0001",
    state: "running",
    after: 41,
    baseSequence: 100,
    nextSequence: 100,
    snapshotRequired: true,
    pid: null,
    supervisorPid: null,
  });
  assert.equal(stale.resets(), 1);
  // The handshake consumes no sequence space, so a retry with the same stale cursor gets
  // the same answer.
  assert.equal(stale.port.appliedSequence, 41);
});

test("a refused attach ends the channel without claiming pi exited", async () => {
  const harness = await startedDetached();
  harness.push({ ok: false, errorCode: "taskNotFound" });
  // `code: null` on purpose: the launcher refused to attach, which says nothing about
  // whether pi ran or what it returned.
  assert.deepEqual(harness.exits, [{ code: null }]);
});

test("detached transport passes control only for writes and relinquishes it on denial", async () => {
  const backend = new FakeDesktopBackend();
  backend.startResult = Promise.resolve({ generation: 1, targetId: "ssh:work" });
  const binding: ExecutionBinding = {
    ...REMOTE_BINDING,
    remoteTaskId: "t-000000000001",
    expectedServerId: "bedc86ef-4b3f-45e5-abd1-d847e67a9bf2",
  };
  let owned = false;
  let rejectSend = false;
  const requests: RemoteTaskControlRequest[] = [];
  const process = new DesktopPiProcessPort("controlled", binding, {
    ...backend.dependencies,
    requestControl: async (request) => {
      requests.push(request);
      if (request.operation === "takeover") owned = true;
      if (request.operation === "release") owned = false;
      return { ok: true, owned, occupied: true, expiresAt: Date.now() + 45_000, remainingMs: 45_000 };
    },
    invoke: async <T>(command: string, args?: Record<string, unknown>) => {
      if (command === "pi_send" && rejectSend) {
        owned = false;
        throw new Error("taskControlRequired");
      }
      return backend.dependencies.invoke<T>(command, args);
    },
  });
  const lines: unknown[] = [];
  process.onLine((line) => lines.push(JSON.parse(line)));
  const starting = process.start();
  await backend.waitForCall("pi_start");
  backend.emit("pi://line", {
    taskId: "controlled", generation: 1, targetId: "ssh:work",
    line: JSON.stringify({
      type: "attached", remoteTaskId: binding.remoteTaskId, state: "running", baseSequence: 1, nextSequence: 1,
    }),
  });
  await starting;
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    await process.send({ type: "get_state", id: "req-1" } as Parameters<typeof process.send>[0]);
    assert.equal(backend.calls.at(-1)?.args?.controllerId, undefined);
    const outgoing = JSON.parse(String(backend.calls.at(-1)?.args?.line));
    assert.match(outgoing.id, /^desk-.+:req-1$/);
    const push = (sequence: number, id: string) => backend.emit("pi://line", {
      taskId: "controlled", generation: 1, targetId: "ssh:work",
      line: JSON.stringify({
        type: "event", stream: "stdout", sequence, ts: 0,
        data: JSON.stringify({ type: "response", command: "get_state", success: true, id }),
      }),
    });
    push(1, "req-1");
    push(2, "desk-other:req-1");
    push(3, outgoing.id);
    assert.deepEqual(lines, [{ type: "response", command: "get_state", success: true, id: "req-1" }]);
    await assert.rejects(process.send({ type: "prompt", message: "blocked" }), /taskControlRequired/);
    assert.equal(backend.calls.filter((call) => call.command === "pi_send").length, 1);

    await takeRemoteTaskControl("controlled", true);
    await process.send({ type: "prompt", message: "permitted", id: "p1" });
    assert.equal(backend.calls.at(-1)?.args?.controllerId, requests[0].controllerId);
    assert.ok(backend.calls.at(-1)?.args?.idempotencyKey);
    rejectSend = true;
    await assert.rejects(process.send({ type: "abort" }), /taskControlRequired/);
    assert.equal(useRemoteTaskControl.getState().tasks.controlled, "occupied");
    // A transport exit doesn't stop the task or abandon its identity.
    backend.emit("pi://exit", { taskId: "controlled", generation: 1, targetId: "ssh:work", code: null });
    assert.equal(process.appliedSequence, 3);
    assert.equal(process.remoteJournalTaskId, binding.remoteTaskId);
    backend.startResult = Promise.resolve({ generation: 2, targetId: "ssh:work" });
    const reconnecting = process.start({ attachAfter: process.appliedSequence ?? undefined });
    await new Promise<void>((resolve) => setImmediate(resolve));
    backend.emit("pi://line", {
      taskId: "controlled", generation: 2, targetId: "ssh:work",
      line: JSON.stringify({
        type: "attached", remoteTaskId: binding.remoteTaskId, state: "running",
        after: 3, baseSequence: 1, nextSequence: 4, snapshotRequired: false,
      }),
    });
    await reconnecting;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const acquires = requests.filter((item) => item.operation === "acquire");
    assert.equal(acquires.length, 2);
    assert.equal(acquires[1].controllerId, acquires[0].controllerId);
    assert.equal(backend.calls.filter((call) => call.command === "pi_start").at(-1)?.args?.attachAfter, 3);
    assert.equal(requests.some((item) => item.operation === "release"), false);
  } finally {
    await process.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(requests.at(-1)?.operation, "release");
});

test("a guarded attach waits for the launcher and refuses an incorrect or missing task", async () => {
  for (const frame of [
    { ok: false, errorCode: "taskNotFound" },
    { type: "attached", remoteTaskId: "t-222222222222", state: "running", baseSequence: 1, nextSequence: 1 },
  ]) {
    const backend = new FakeDesktopBackend();
    backend.startResult = Promise.resolve({ generation: 1, targetId: "ssh:work" });
    const process = new DesktopPiProcessPort("guarded", {
      ...REMOTE_BINDING,
      remoteTaskId: "t-000000000001",
      expectedServerId: "bedc86ef-4b3f-45e5-abd1-d847e67a9bf2",
    }, backend.dependencies);
    let connected = false;
    const start = process.start().then(() => { connected = true; });
    const rejected = assert.rejects(start, /taskNotFound|remoteTaskChannelClosed/);
    await backend.waitForCall("pi_start");
    assert.equal(connected, false);
    await assert.rejects(process.send({ type: "get_state" }), /Pi is not running/);
    backend.emit("pi://line", {
      taskId: "guarded", generation: 1, targetId: "ssh:work", line: JSON.stringify(frame),
    });
    await rejected;
    assert.deepEqual(backend.calls.map((call) => call.command), ["pi_start", "pi_stop"]);
    assert.equal(backend.listenerCount(), 0);
  }
});

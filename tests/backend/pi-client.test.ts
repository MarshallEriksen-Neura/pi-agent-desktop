import assert from "node:assert/strict";
import test from "node:test";
import {
  PiClient,
  PiRequestError,
  configurePiClientForTests,
  onAnyTaskEvent,
  onPiClientDisposed,
  peekPiClient,
  resetPiClientForTests,
} from "../../src/lib/pi/client";
import type {
  PiProcessExit,
  PiProcessPort,
  PiProcessStartOptions,
} from "../../src/lib/backend/ports/pi-process";
import type { PiCommand, PiResponse } from "../../src/lib/pi/protocol";

class FakePiProcess implements PiProcessPort {
  readonly taskId = "default";
  readonly sent: PiCommand[] = [];
  startedWith: PiProcessStartOptions | undefined;
  failSend: Error | null = null;
  failStop: Error | null = null;
  sendBarrier: Promise<void> | null = null;
  startCount = 0;
  private readonly lineHandlers = new Set<(line: string) => void>();
  private readonly stderrHandlers = new Set<(line: string) => void>();
  private readonly exitHandlers = new Set<(exit: PiProcessExit) => void>();

  async start(options?: PiProcessStartOptions): Promise<void> {
    this.startCount += 1;
    this.startedWith = options;
  }

  async send(command: PiCommand): Promise<void> {
    this.sent.push(command);
    await this.sendBarrier;
    if (this.failSend) throw this.failSend;
  }

  async stop(): Promise<void> {
    if (this.failStop) throw this.failStop;
    return undefined;
  }

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return () => {
      this.lineHandlers.delete(handler);
    };
  }

  onStderr(handler: (line: string) => void): () => void {
    this.stderrHandlers.add(handler);
    return () => {
      this.stderrHandlers.delete(handler);
    };
  }

  onExit(handler: (exit: PiProcessExit) => void): () => void {
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  emitLine(value: unknown): void {
    const line = typeof value === "string" ? value : JSON.stringify(value);
    this.lineHandlers.forEach((handler) => handler(line));
  }

  emitExit(code: number | null): void {
    this.exitHandlers.forEach((handler) => handler({ code }));
  }
}

test("/compact forwards optional instructions to Pi without changing their contents", async () => {
  const { runBuiltinCommand } = await import("../../src/lib/pi/commands");
  const { clearChatStore } = await import("../../src/lib/pi/chat");
  const process = new FakePiProcess();
  const client = configurePiClientForTests(process);
  try {
    await client.start();
    for (const input of ["/compact", "/compact  保留 API  约定\n和文件路径  "]) {
      assert.equal(runBuiltinCommand(input), true);
      const command = process.sent.at(-1) as PiCommand & { id: string };
      const { id, ...request } = command;
      assert.deepEqual(request, input === "/compact" ? { type: "compact" } : {
        type: "compact", customInstructions: "保留 API  约定\n和文件路径",
      });
      process.emitLine({ type: "response", command: "compact", id, success: true });
      await Promise.resolve();
    }
    assert.equal(process.sent.length, 2);
  } finally {
    clearChatStore(client.taskId);
    resetPiClientForTests();
  }
});

test("/compact protects the active turn, pending summary and cancellation until the matching response", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { runBuiltinCommand, canSubmitDuringCompaction } = await import("../../src/lib/pi/commands");
  const { getChatStore, clearChatStore } = await import("../../src/lib/pi/chat");
  const process = new FakePiProcess();
  const client = configurePiClientForTests(process);
  const chat = getChatStore(client.taskId);
  try {
    await client.start();
    chat.getState().init();
    chat.setState({ streaming: true });
    assert.equal(runBuiltinCommand("/compact"), true);
    assert.equal(process.sent.length, 0);
    chat.setState({ streaming: false, compacting: "manual" });
    assert.equal(canSubmitDuringCompaction(client.taskId, "another prompt"), false);
    chat.setState({ compacting: "overflow" });
    assert.equal(runBuiltinCommand("/compact"), true);
    assert.equal(process.sent.length, 0);
    chat.setState({ compacting: undefined });
    runBuiltinCommand("/compact first");
    const start = chat.getState().compactionNotice;
    assert.equal(start?.phase, "running");
    assert.equal(start?.customInstructions, "first");
    process.emitLine({ type: "compaction_start", reason: "manual" });
    assert.equal(chat.getState().compactionNotice, start);
    const id = (process.sent[0] as { id: string }).id;
    assert.equal(client.compactPending, true);
    assert.equal(canSubmitDuringCompaction(client.taskId, "hello"), false);
    runBuiltinCommand("/compact second");
    context.mock.timers.tick(60_000);
    assert.deepEqual(process.sent.map((c) => c.type), ["compact", "get_state"]);
    const probe = process.sent[1] as { id: string };
    process.emitLine({ type: "response", command: "get_state", id: probe.id, success: true, data: { isCompacting: true } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    process.emitLine({ type: "compaction_end", reason: "manual", aborted: true });
    assert.equal(chat.getState().compactionNotice?.phase, "cancelled");
    runBuiltinCommand("/compact");
    assert.equal(process.sent.length, 2);
    process.emitLine({ type: "response", command: "compact", id, success: false, error: "Compaction cancelled" });
    assert.equal(client.compactPending, false);
    assert.equal(canSubmitDuringCompaction(client.taskId, "hello"), true);
    runBuiltinCommand("/compact third");
    assert.equal(process.sent.length, 3);
    await Promise.resolve();
    assert.equal(chat.getState().compactionNotice?.customInstructions, "third");
    process.emitLine({ type: "response", command: "compact", id: (process.sent[2] as { id: string }).id, success: true });
    await Promise.resolve();
    assert.equal(chat.getState().compactionNotice?.phase, "success");
  } finally {
    clearChatStore(client.taskId);
    resetPiClientForTests();
  }
});

test("manual compact keeps retry instructions on failure, ignores late replies and never retains the summary", async () => {
  const { getChatStore, clearChatStore } = await import("../../src/lib/pi/chat");
  const process = new FakePiProcess();
  const client = configurePiClientForTests(process);
  const chat = getChatStore(client.taskId);
  try {
    await client.start();
    chat.getState().init();
    const pending = chat.getState().compact("retain filenames");
    const id = (process.sent[0] as { id: string }).id;
    process.emitLine({ type: "response", command: "compact", id, success: false, error: "503 provider unavailable" });
    await pending;
    const failed = chat.getState().compactionNotice;
    assert.equal(failed?.phase, "failed");
    assert.equal(failed?.error, "503 provider unavailable");
    const retry = chat.getState().compact(failed?.customInstructions);
    const cmd = process.sent[1] as { id: string; customInstructions?: string };
    assert.equal(cmd.customInstructions, "retain filenames");
    process.emitLine({ type: "compaction_end", reason: "manual", result: {
      summary: "sensitive content", tokensBefore: 83424, estimatedTokensAfter: 45499,
    } });
    const done = chat.getState().compactionNotice;
    assert.equal(done?.phase, "success");
    assert.equal(done?.tokensBefore, 83424);
    assert.equal(done?.estimatedTokensAfter, 45499);
    assert.equal(done?.customInstructions, undefined);
    assert.doesNotMatch(JSON.stringify(done), /sensitive content/);
    chat.getState().dismissCompaction();
    process.emitLine({ type: "response", command: "compact", id: cmd.id, success: true, data: { summary: "sensitive content" } });
    await retry;
    assert.equal(chat.getState().compactionNotice, undefined);
    const next = chat.getState().compact();
    chat.getState().load([]);
    process.emitLine({ type: "response", command: "compact", id: (process.sent[2] as { id: string }).id, success: false, error: "stale" });
    await next;
    assert.equal(chat.getState().compactionNotice, undefined);
    const disconnected = chat.getState().compact();
    process.emitExit(1);
    await disconnected;
    assert.equal(chat.getState().compactionNotice?.phase, "failed");
    assert.equal(chat.getState().compacting, undefined);
  } finally {
    clearChatStore(client.taskId);
    resetPiClientForTests();
  }
});

test("a lost compact response is bounded when Pi is idle or its state probe fails", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const idle of [true, false]) {
    const process = new FakePiProcess();
    const client = new PiClient("test-task", process);
    const pending = client.request({ type: "compact" }, 100);
    context.mock.timers.tick(100);
    const probe = process.sent[1] as { id: string };
    if (idle) {
      process.emitLine({ type: "response", command: "get_state", id: probe.id, success: true, data: { isCompacting: false } });
    } else {
      context.mock.timers.tick(5_000);
    }
    await assert.rejects(pending, (e: unknown) =>
      e instanceof PiRequestError && e.kind === "timeout" && e.command === "compact");
    assert.equal(client.compactPending, false);
  }
});

test("PiClient uses the injected process port and preserves caller ids", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);

  await client.start({ cwd: "D:/work", resumePath: "session-1" });
  const responsePromise = client.request<{ ok: true }>(
    { type: "bash", command: "pwd", id: "cmd-1" },
    100
  );

  assert.deepEqual(process.startedWith, { cwd: "D:/work", resumePath: "session-1" });
  assert.deepEqual(process.sent[0], { type: "bash", command: "pwd", id: "cmd-1" });

  process.emitLine({
    type: "response",
    command: "bash",
    success: true,
    id: "cmd-1",
    data: { ok: true },
  } satisfies PiResponse);

  assert.deepEqual(await responsePromise, {
    type: "response",
    command: "bash",
    success: true,
    id: "cmd-1",
    data: { ok: true },
  });
});

test("PiClient rejects pending requests on send failure and process exit", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);
  process.failSend = new Error("broken pipe");

  await assert.rejects(
    () => client.request({ type: "get_state" }, 100),
    (error) =>
      error instanceof PiRequestError &&
      error.kind === "send" &&
      error.command === "get_state" &&
      error.detail === "broken pipe"
  );

  process.failSend = null;
  const pending = client.request({ type: "get_available_models" }, 1_000);
  process.emitExit(9);

  await assert.rejects(
    () => pending,
    (error) =>
      error instanceof PiRequestError &&
      error.kind === "exit" &&
      error.exitCode === 9
  );
});

test("a prompt deadline preserves correlation for a late response", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);
  const warnings: PiRequestError[] = [];
  const pending = client.request(
    { type: "prompt", id: "prompt-msg-3517372", message: "keep working" },
    15_000,
    { onTimeout: (error) => warnings.push(error) }
  );
  process.emitLine({ type: "agent_start" });
  context.mock.timers.tick(15_001);
  assert.equal(warnings.length, 1);
  process.emitLine({
    type: "response",
    command: "prompt",
    success: true,
    id: "prompt-msg-3517372",
    data: { disposition: "started" },
  });
  assert.equal((await pending).success, true);
  assert.equal(process.sent.length, 1, "the deadline never resends the prompt");
});

test("activity cannot hide a send failure after the prompt deadline", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);
  let releaseSend!: () => void;
  process.sendBarrier = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });

  const pending = client.request(
    { type: "prompt", id: "prompt-msg-slow-transport", message: "deliver once" },
    15_000,
    { onTimeout: () => undefined }
  );
  context.mock.timers.tick(15_001);
  process.emitLine({ type: "agent_start" });
  process.failSend = new Error("SSH send failed after deadline");
  const rejected = assert.rejects(pending, (error: unknown) =>
    error instanceof PiRequestError && error.kind === "send"
  );
  releaseSend();
  await rejected;
});

test("old-turn activity does not hide a late prompt refusal", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);

  const pending = client.request(
    { type: "prompt", id: "prompt-msg-race", message: "continue" },
    15_000,
    { onTimeout: () => undefined }
  );
  process.emitLine({ type: "agent_start" });
  process.emitLine({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "previous turn" },
  });
  context.mock.timers.tick(15_001);
  process.emitLine({
    type: "response",
    command: "prompt",
    success: false,
    id: "prompt-msg-race",
    error: "prompt refused",
  });

  assert.deepEqual(await pending, {
    type: "response",
    command: "prompt",
    success: false,
    id: "prompt-msg-race",
    error: "prompt refused",
  });
});

test("unkeyed activity cannot acknowledge multiple pending prompts", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);

  const first = client.request(
    { type: "prompt", id: "prompt-msg-first", message: "first" },
    50
  );
  const second = client.request(
    { type: "prompt", id: "prompt-msg-second", message: "second" },
    50
  );
  process.emitLine({ type: "agent_start" });
  process.emitLine({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "first turn" },
  });
  process.emitLine({
    type: "response",
    command: "prompt",
    success: false,
    id: "prompt-msg-second",
    error: "second refused",
  });
  process.emitLine({
    type: "response",
    command: "prompt",
    success: false,
    id: "prompt-msg-first",
    error: "first refused",
  });
  assert.equal((await first).success, false);
  assert.equal((await second).success, false);
});

test("cancelling an advisory prompt wait releases it without sending again", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);
  const controller = new AbortController();
  const pending = client.request({ type: "prompt", message: "wait" }, 15_000, {
    signal: controller.signal,
    onTimeout: () => undefined,
  });
  context.mock.timers.tick(15_001);
  const rejected = assert.rejects(pending, (error: unknown) =>
    error instanceof PiRequestError && error.kind === "stopped"
  );
  controller.abort();
  await rejected;
  assert.equal(process.sent.length, 1);
});

test("a prompt without a response or turn activity still times out", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);

  await assert.rejects(
    () => client.request({ type: "prompt", message: "unobserved" }, 10),
    (error: unknown) =>
      error instanceof PiRequestError &&
      error.kind === "timeout" &&
      error.command === "prompt"
  );
});

test("non-prompt RPC keeps a hard deadline even with an advisory callback", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);

  let advisoryCalled = false;
  const pending = client.request({ type: "get_state" }, 10, {
    onTimeout: () => { advisoryCalled = true; },
  });
  process.emitLine({ type: "agent_start" });

  await assert.rejects(
    () => pending,
    (error: unknown) =>
      error instanceof PiRequestError &&
      error.kind === "timeout" &&
      error.command === "get_state"
  );
  assert.equal(advisoryCalled, false);
});

test("getPiClient singleton is explicit and resettable for tests", () => {
  const firstProcess = new FakePiProcess();
  const first = configurePiClientForTests(firstProcess);
  const second = configurePiClientForTests(new FakePiProcess());

  assert.notEqual(first, second);
  resetPiClientForTests();
});

test("PiClient keeps a live process coherent when stop fails", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("test-task", process);
  await client.start();

  const pending = client.request({ type: "get_state" }, 1_000);
  const request = process.sent[0] as PiCommand & { id?: string };
  process.failStop = new Error("stop rejected");
  await assert.rejects(() => client.stop(), /stop rejected/);

  process.emitLine({
    type: "response",
    command: "get_state",
    success: true,
    id: request.id,
    data: {},
  });
  assert.equal((await pending).success, true);

  await client.start();
  assert.equal(process.startCount, 1);
});

/**
 * Extension UI is the reason the cross-task bus exists. `useExtUi.init()` runs
 * at boot, before the first conversation resolves, so it has no task id to bind
 * to — and every real task id is a UUID, so binding to the implicit `"default"`
 * task meant a blocking `select`/`editor` from a real conversation reached
 * nobody and hung that turn forever.
 */
test("onAnyTaskEvent sees clients created after it subscribed", () => {
  resetPiClientForTests();
  const seen: Array<{ taskId: string; id: string }> = [];
  const off = onAnyTaskEvent("extension_ui_request", (taskId, e) => {
    if (e.type !== "extension_ui_request") return;
    seen.push({ taskId, id: e.id });
  });

  // subscribed first, client born second — the boot-order case
  const process = new FakePiProcess();
  const client = new PiClient("task-uuid-1", process);
  process.emitLine({
    type: "extension_ui_request",
    id: "req-1",
    method: "select",
    title: "pick",
    options: ["a", "b"],
  });

  assert.deepEqual(seen, [{ taskId: "task-uuid-1", id: "req-1" }]);

  // and the task id must be the *originating* one, so the reply can be routed
  // back to the process that is actually blocked
  const other = new FakePiProcess();
  const otherClient = new PiClient("task-uuid-2", other);
  other.emitLine({
    type: "extension_ui_request",
    id: "req-2",
    method: "confirm",
    title: "ok?",
  });
  assert.deepEqual(seen[1], { taskId: "task-uuid-2", id: "req-2" });

  off();
  process.emitLine({
    type: "extension_ui_request",
    id: "req-3",
    method: "confirm",
    title: "after unsubscribe",
  });
  assert.equal(seen.length, 2);

  client.dispose();
  otherClient.dispose();
});

test("peekPiClient does not create a client, and dispose notifies", () => {
  resetPiClientForTests();
  assert.equal(peekPiClient("never-seen"), undefined);

  const disposed: string[] = [];
  const off = onPiClientDisposed((taskId) => disposed.push(taskId));

  const client = configurePiClientForTests(new FakePiProcess());
  // configurePiClientForTests registers under the active task id
  assert.equal(peekPiClient("default"), client);

  resetPiClientForTests();
  // resetPiClientForTests clears the registry without firing dispose subs;
  // subscriptions themselves must survive so a live consumer stays attached
  assert.equal(peekPiClient("default"), undefined);
  assert.deepEqual(disposed, []);
  off();
});

/**
 * pi never acks `extension_ui_response`: its stdin dispatcher resolves the
 * waiting extension promise and returns before `handleCommand`, so no `response`
 * is emitted. `request()` would therefore hang for its full timeout — which left
 * every answered dialog stuck on screen for 15s and then reported a failure,
 * even though pi had taken the answer and moved on. `write()` reports only
 * whether the write itself landed.
 */
test("write resolves without an ack and surfaces send failures", async () => {
  const process = new FakePiProcess();
  const client = new PiClient("task-uuid-3", process);
  await client.start();

  // no response is ever emitted for this command — must not hang
  await client.write({
    type: "extension_ui_response",
    id: "dialog-1",
    value: "picked",
  });
  assert.deepEqual(process.sent[0], {
    type: "extension_ui_response",
    id: "dialog-1",
    value: "picked",
  });

  // a failed write is still a real failure the sheet must report
  process.failSend = new Error("broken pipe");
  await assert.rejects(
    () =>
      client.write({
        type: "extension_ui_response",
        id: "dialog-2",
        cancelled: true,
      }),
    (error: unknown) =>
      error instanceof PiRequestError &&
      error.kind === "send" &&
      error.command === "extension_ui_response" &&
      error.requestId === "dialog-2"
  );
});

/**
 * A `prompt` must survive the local `streaming` mirror being wrong.
 *
 * pi rejects a second `prompt` while its own `isStreaming` is true unless the
 * command names a `streamingBehavior`. Our mirror is cleared by three paths pi
 * does not treat as terminal — `abort()` clearing optimistically while pi
 * unwinds a bash child, a model error pi follows with compaction, and `load()`
 * on a reattach to a mid-turn detached task — so `send`/`retryLast` can pass
 * their guard and issue a bare prompt into a live turn. That surfaced as a
 * failed turn claiming the task had stopped, when pi never stopped and the
 * message was simply dropped.
 *
 * Two properties, one cause:
 *   1. every `prompt` carries `streamingBehavior`, so a desync queues;
 *   2. inbound assistant content re-asserts `streaming`, so the mirror repairs
 *      itself even when `agent_start` arrived before we were attached.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { PiInputTooLargeError, type PiProcessExit, type PiProcessPort } from "../../src/lib/backend/ports/pi-process";
import type { PiCommand } from "../../src/lib/pi/protocol";
import { configurePiClientForTests, resetPiClientForTests } from "../../src/lib/pi/client";
import { resetPiStoreForTests, getPiStore } from "../../src/lib/pi/store";
import { getChatStore, clearChatStores } from "../../src/lib/pi/chat";
import { en } from "../../src/lib/i18n/en";
import { useExtUi } from "../../src/lib/pi/ext-ui";
import { initAgentBridge, destroyAgentBridge } from "../../src/lib/pi/agent-bridge";
import { setActiveTaskId } from "../../src/lib/pi/task-context";
import { useUI } from "../../src/lib/store";
import { configureBrowserBackend, resetBackendContainerForTests, type BackendPorts } from "../../src/lib/backend/composition/container";
import { mockPetWindowPort } from "../../src/lib/backend/mock/pet-window";

const TASK = "default";

/** Records commands and answers each one, so `request` never waits out its timeout. */
class ScriptedProcess implements PiProcessPort {
  readonly taskId = TASK;
  readonly sent: (PiCommand & { id?: string })[] = [];
  /** When set, every `prompt` is NACKed with this reason instead of acked. */
  nackPromptWith: string | null = null;
  /** Simulate an ambiguous transport failure after observing one prompt. */
  failPromptOnce = false;
  /** Simulate a Pi build whose prompt response arrives late, after turn events. */
  promptActivityWithoutResponse = false;
  deferPromptResponse = false;
  cleared?: { steering: string[]; followUp: string[] };
  private readonly lineHandlers = new Set<(line: string) => void>();

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async send(command: PiCommand): Promise<void> {
    const cmd = command as PiCommand & { id?: string };
    this.sent.push(cmd);
    if (cmd.type === "prompt" && this.failPromptOnce) {
      this.failPromptOnce = false;
      throw new Error("ambiguous transport failure");
    }
    if (cmd.type === "prompt" && this.promptActivityWithoutResponse) {
      void Promise.resolve().then(() => {
        this.emit({ type: "agent_start" });
        this.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "still working" },
        });
      });
      return;
    }
    if (cmd.type === "prompt" && this.deferPromptResponse) return;
    if (cmd.type === "clear_queue" && this.cleared) {
      this.emit({ type: "queue_update", steering: [], followUp: [] });
    }
    const nack = cmd.type === "prompt" && this.nackPromptWith !== null;
    // Ack on a microtask, mirroring a real round-trip closely enough that the
    // store's `await` resolves without a timer.
    void Promise.resolve().then(() =>
      this.emit({
        type: "response",
        command: cmd.type,
        success: !nack,
        id: cmd.id,
        ...(cmd.type === "clear_queue" ? { data: this.cleared } : {}),
        ...(nack ? { error: this.nackPromptWith } : {}),
      }),
    );
  }

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return () => {
      this.lineHandlers.delete(handler);
    };
  }

  onStderr(): () => void {
    return () => undefined;
  }

  onExit(_handler: (exit: PiProcessExit) => void): () => void {
    return () => undefined;
  }

  emit(value: unknown): void {
    const line = JSON.stringify(value);
    this.lineHandlers.forEach((handler) => handler(line));
  }

  replyToPrompt(success = true, error?: string): void {
    const prompt = this.sent.filter((command) => command.type === "prompt").at(-1);
    assert.ok(prompt);
    this.emit({ type: "response", command: "prompt", id: prompt.id, success, error });
  }
}

function setup(): { process: ScriptedProcess; chat: ReturnType<typeof getChatStore> } {
  useExtUi.setState({ toasts: [] });
  const process = new ScriptedProcess();
  configurePiClientForTests(process);
  const chat = getChatStore(TASK);
  chat.getState().init();
  // `send` refuses to dispatch unless pi looks usable, and this test is about
  // what gets dispatched.
  getPiStore(TASK).setState({ status: "ready" });
  return { process, chat };
}

function teardown(): void {
  resetPiStoreForTests();
  clearChatStores();
  resetPiClientForTests();
  useExtUi.setState({ toasts: [] });
}

test("steer and follow-up start once if the previous run settles in transit", async () => {
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    for (const mode of ["steer", "followUp"] as const) {
      process.emit({ type: "agent_start" });
      process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "old" } });
      const sending = chat.getState()[mode]("next", ["data:image/png;base64,AA=="]);
      const command = process.sent.at(-1);
      assert.ok(command?.type === "prompt");
      assert.equal(command.streamingBehavior, mode);
      assert.equal(command.images?.[0].data, "AA==");
      process.emit({ type: "agent_settled" });
      process.emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });
      process.emit({ type: "agent_start" });
      await sending;
      assert.equal(chat.getState().messages.at(-1)?.deliveryStatus, "delivered");
      assert.equal(chat.getState().streaming, true);
      assert.deepEqual(chat.getState().queue, []);
    }
    assert.equal(process.sent.length, 2);
  } finally { teardown(); }
});

test("pending input doesn't split a streaming assistant or duplicate its final snapshot", async () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "agent_start" });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first " } });
    await chat.getState().followUp("later");
    process.emit({ type: "queue_update", steering: [], followUp: ["later"] });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "second" } });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "first second" } });
    assert.deepEqual(chat.getState().messages.map((m) => m.text), ["first second", "later"]);
    assert.equal(chat.getState().messages[1].deliveryStatus, "pending");
    process.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    process.emit({ type: "queue_update", followUp: [] });
    process.emit({ type: "message_start", message: { role: "user" } });
    process.emit({ type: "message_end", message: { role: "user" } });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "answer" } });
    assert.deepEqual(chat.getState().messages.map((m) => m.text), ["first second", "later", "answer"]);
    assert.equal(chat.getState().messages[1].deliveryStatus, "delivered");
  } finally { teardown(); }
});

test("concurrent prompts survive partial snapshots, identical text and out-of-order ACKs", async () => {
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    process.emit({ type: "agent_start" });
    const pending = [chat.getState().followUp("same"), chat.getState().followUp("same"), chat.getState().steer("now")];
    process.emit({ type: "queue_update", followUp: ["same"], steering: [] });
    assert.equal(chat.getState().queue.length, 3);
    process.emit({ type: "queue_update", followUp: ["same", "same"], steering: ["now"] });
    process.emit({ type: "queue_update", followUp: ["same"] });
    assert.deepEqual(chat.getState().messages.map((m) => m.deliveryStatus), ["delivered", "pending", "pending"]);
    for (const command of [...process.sent].reverse()) {
      process.emit({ type: "response", command: "prompt", id: command.id, success: true, data: { disposition: "queued" } });
    }
    await Promise.all(pending);
    assert.equal(chat.getState().queue.length, 2);
    process.cleared = { steering: ["now"], followUp: ["same"] };
    await chat.getState().abort();
    assert.deepEqual(chat.getState().messages.map((m) => m.deliveryStatus), ["delivered", "withdrawn", "withdrawn"]);
    assert.equal(chat.getState().withdrawn, "now\n\nsame");
    assert.deepEqual(chat.getState().queue, []);
    chat.getState().dismissWithdrawn();
    assert.equal(chat.getState().withdrawn, "");
    assert.equal(process.sent.length, 5);
  } finally { teardown(); }
});

test("refused mid-turn input leaves the live answer running and a late ACK cannot change a loaded session", async () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "agent_start" });
    process.nackPromptWith = "busy compacting";
    await chat.getState().steer("rejected");
    assert.equal(chat.getState().messages.at(-1)?.errorText, "busy compacting");
    assert.deepEqual(chat.getState().queue, []);
    assert.equal(chat.getState().streaming, true);
    process.deferPromptResponse = true;
    const sending = chat.getState().followUp("old session");
    chat.getState().load([]);
    process.replyToPrompt(false, "late");
    await sending;
    assert.deepEqual(chat.getState().messages, []);
    assert.equal(useExtUi.getState().toasts.length, 1);
  } finally { teardown(); }
});

test("a normal send queued by Pi keeps its bubble identity even if consumed before ACK", async () => {
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    const sending = chat.getState().send("late");
    const prompt = process.sent[0];
    process.emit({ type: "queue_update", followUp: ["late"] });
    assert.equal(chat.getState().queue[0].id, chat.getState().messages[0].id);
    process.emit({ type: "queue_update", followUp: [] });
    process.emit({ type: "response", command: "prompt", id: prompt.id, success: true, data: { disposition: "queued" } });
    await sending;
    assert.deepEqual(chat.getState().queue, []);
    assert.equal(chat.getState().messages[0].deliveryStatus, "delivered");
  } finally { teardown(); }
});

test("stop restores only text returned by Pi and retires pending acknowledgements", async () => {
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    process.emit({ type: "agent_start" });
    const a = chat.getState().steer("in transit");
    const b = chat.getState().followUp("returned");
    process.cleared = { steering: [], followUp: ["returned"] };
    await Promise.all([a, b, chat.getState().abort()]);
    assert.equal(chat.getState().withdrawn, "returned");
    assert.deepEqual(chat.getState().messages.map((m) => m.deliveryStatus), ["unknown", "withdrawn"]);
    assert.deepEqual(chat.getState().queue, []);
    assert.equal(chat.getState().streaming, false);
    assert.equal(chat.getState().stopping, false);
    process.replyToPrompt(false, "late");
    assert.equal(useExtUi.getState().toasts.length, 0);
  } finally { teardown(); }
});

test("the composer follows the focused session while a background turn runs or fails", async () => {
  const other = new ScriptedProcess();
  configureBrowserBackend({ createPiProcess: () => other, petWindow: mockPetWindowPort } as unknown as BackendPorts);
  const { process, chat } = setup();
  try {
    initAgentBridge();
    getPiStore(TASK).setState({ status: "disconnected" });
    await getPiStore(TASK).getState().connect();
    process.emit({ type: "agent_start" });
    assert.equal(useUI.getState().agentRunning, true);
    setActiveTaskId("other");
    assert.equal(useUI.getState().agentRunning, false);
    assert.equal(chat.getState().streaming, true);
    setActiveTaskId(TASK);
    assert.equal(useUI.getState().agentRunning, true);
    setActiveTaskId("other");
    getChatStore("other").getState().init();
    other.emit({ type: "agent_start" });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "error", reason: "error" } });
    assert.equal(useUI.getState().agentRunning, true);
    other.emit({ type: "agent_settled", aborted: true });
    assert.equal(useUI.getState().agentRunning, false);
  } finally {
    destroyAgentBridge();
    setActiveTaskId(TASK);
    useUI.getState().endAgentRun();
    teardown();
    resetBackendContainerForTests();
  }
});

test("a prompt names its streaming behavior so a stale mirror queues instead of failing", async () => {
  const { process, chat } = setup();
  try {
    await chat.getState().send("hello");

    const prompt = process.sent.find((c) => c.type === "prompt");
    assert.ok(prompt, "a prompt was dispatched");
    assert.equal(
      (prompt as { streamingBehavior?: string }).streamingBehavior,
      "followUp",
      "pi rejects a bare prompt mid-turn; followUp keeps the user's text as its own late turn",
    );
    // The happy path is unchanged: pi ignores the field when it is idle, so this
    // is still one prompt, not a queue entry.
    assert.equal(chat.getState().messages.filter((m) => m.role === "user").length, 1);
    assert.equal(chat.getState().messages[0].delivery, undefined);
  } finally {
    teardown();
  }
});

test("retryLast also names its streaming behavior", async () => {
  const { process, chat } = setup();
  try {
    await chat.getState().send("first");
    // The turn failed, which is the only state retryLast runs from.
    chat.setState((s) => ({
      streaming: false,
      messages: [
        ...s.messages,
        {
          id: "err-1",
          role: "assistant" as const,
          text: "",
          thinking: "",
          tools: [],
          streaming: false,
          isError: true,
          errorText: "boom",
        },
      ],
    }));

    await chat.getState().retryLast();

    const prompts = process.sent.filter((c) => c.type === "prompt");
    assert.equal(prompts.length, 2, "the retry re-issued the prompt");
    assert.equal(
      (prompts[1] as { streamingBehavior?: string }).streamingBehavior,
      "followUp",
      "retry is the likeliest desync: pi runs compaction after a model error",
    );
  } finally {
    teardown();
  }
});

test("a legacy input limit rejection leaves Pi connected for the next message", async () => {
  const { process, chat } = setup();
  try {
    const send = process.send.bind(process);
    process.send = async (cmd) => {
      if (cmd.type === "prompt" && cmd.images?.length) throw new PiInputTooLargeError(1024 * 1024);
      return send(cmd);
    };
    await chat.getState().send("image", ["data:image/png;base64,AA=="]);
    assert.equal(chat.getState().messages.at(-1)?.errorText, en["agent.piInputTooLarge"].replace("{limit}", "1"));
    assert.equal(chat.getState().streaming, false);
    assert.equal(getPiStore(TASK).getState().status, "ready");
    await chat.getState().send("text only");
    assert.ok(process.sent.some(cmd => cmd.type === "prompt" && cmd.message === "text only"));
  } finally {
    teardown();
  }
});

test("retryLast reuses the request identity after an ambiguous send failure", async () => {
  const { process, chat } = setup();
  try {
    process.failPromptOnce = true;
    await chat.getState().send("retry safely");
    assert.equal(chat.getState().messages.at(-1)?.isError, true);
    assert.equal(getPiStore(TASK).getState().status, "disconnected");

    // A real retry happens after the detached channel reports usable again.
    getPiStore(TASK).setState({ status: "ready", lastError: null });
    await chat.getState().retryLast();

    const prompts = process.sent.filter((command) => command.type === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(
      prompts[1].id,
      prompts[0].id,
      "a retry must preserve the request id that owns the detached launcher key"
    );
  } finally {
    teardown();
  }
});

test("live turn output survives the prompt deadline and a late acknowledgement", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { process, chat } = setup();
  try {
    process.promptActivityWithoutResponse = true;
    const sending = chat.getState().send("slow preflight");
    await Promise.resolve();
    context.mock.timers.tick(15_001);

    const prompt = process.sent.find((command) => command.type === "prompt");
    assert.equal(prompt?.id?.startsWith("prompt-msg-"), true);
    assert.equal(
      chat.getState().messages.some((message) => message.isError),
      false,
      "an ACK deadline does not turn live assistant output into an error",
    );
    assert.equal(chat.getState().streaming, true);
    assert.equal(chat.getState().messages.at(-1)?.text, "still working");
    assert.equal(useExtUi.getState().toasts.length, 0, "visible progress needs no warning");
    process.replyToPrompt();
    await sending;
    process.emit({ type: "agent_settled" });
    assert.equal(chat.getState().streaming, false);
    assert.equal(process.sent.filter((command) => command.type === "prompt").length, 1);
  } finally {
    teardown();
  }
});

test("slow preflight shows an advisory notice and keeps Stop available", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    const sending = chat.getState().send("preflight uses AI");
    context.mock.timers.tick(15_001);
    assert.equal(chat.getState().streaming, true);
    assert.equal(chat.getState().messages.some((message) => message.isError), false);
    assert.equal(useExtUi.getState().toasts.at(-1)?.kind, "warning");
    assert.match(useExtUi.getState().toasts.at(-1)?.message ?? "", /Still waiting/);

    process.replyToPrompt();
    await sending;
    assert.equal(chat.getState().streaming, true, "ACK is not turn completion");
    assert.equal(process.sent.filter((command) => command.type === "prompt").length, 1);
  } finally {
    teardown();
  }
});

test("a late prompt refusal remains authoritative after old-turn output", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    const sending = chat.getState().send("new prompt");
    process.emit({ type: "agent_start" });
    process.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "older turn" },
    });
    context.mock.timers.tick(15_001);
    process.replyToPrompt(false, "preflight refused");
    await sending;
    assert.equal(chat.getState().messages.at(-1)?.errorText, en["agent.promptRefused"]);
    assert.equal(chat.getState().messages.at(-1)?.errorDetail, "preflight refused");
    assert.equal(chat.getState().streaming, false);
  } finally {
    teardown();
  }
});

test("Stop cancels an overdue local prompt wait without a false error", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    const sending = chat.getState().send("wait forever");
    context.mock.timers.tick(15_001);
    const stopped = chat.getState().abort();
    await Promise.all([sending, stopped]);
    assert.deepEqual(process.sent.slice(-2).map((command) => command.type), ["clear_queue", "abort"]);
    assert.equal(chat.getState().streaming, false);
    assert.equal(chat.getState().messages.some((message) => message.isError), false);
    assert.equal(process.sent.filter((command) => command.type === "abort").length, 1);
    assert.equal(process.sent.filter((command) => command.type === "prompt").length, 1);
  } finally {
    teardown();
  }
});

test("a settled turn stays settled when its prompt acknowledgement is overdue", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { process, chat } = setup();
  try {
    process.promptActivityWithoutResponse = true;
    const sending = chat.getState().send("complete before ACK");
    await Promise.resolve();
    process.emit({ type: "agent_settled" });
    context.mock.timers.tick(15_001);
    assert.equal(chat.getState().streaming, false);
    assert.equal(chat.getState().messages.some((message) => message.isError), false);
    assert.equal(useExtUi.getState().toasts.length, 0);
    process.replyToPrompt();
    await sending;
    assert.equal(chat.getState().streaming, false);
  } finally {
    teardown();
  }
});

test("assistant content re-asserts streaming when agent_start was never seen", () => {
  const { process, chat } = setup();
  try {
    // Exactly the reattach case: the turn began before our attach cursor, so no
    // `agent_start` reaches us and `load()` left the mirror idle.
    chat.setState({ streaming: false, messages: [] });

    process.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "mid-turn token" },
    });

    assert.equal(
      chat.getState().streaming,
      true,
      "content is proof of a live turn, so the composer must lock and offer Stop",
    );
    const last = chat.getState().messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(last?.text, "mid-turn token");
  } finally {
    teardown();
  }
});

test("a refused prompt does not claim the task stopped", async () => {
  const { process, chat } = setup();
  try {
    // The one cause `streamingBehavior` cannot cover: pi refuses outright while
    // compaction holds the session, and no turn starts.
    process.nackPromptWith =
      "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

    await chat.getState().send("hello");

    const last = chat.getState().messages.at(-1);
    assert.equal(last?.isError, true);
    // Asserted against the dictionary, not a literal: the point is which key is
    // wired up, and copy is allowed to change without breaking this.
    assert.equal(
      last?.errorText,
      en["agent.promptRefused"],
      "a NACK is a pre-turn refusal, so the notice must not describe a run that never happened",
    );
    assert.notEqual(
      last?.errorText,
      en["agent.taskFailed"],
      "the old shared key claimed the task stopped, which is what this fixes",
    );
    assert.match(last?.errorDetail ?? "", /compaction is in progress/, "pi's reason survives");
    assert.equal(chat.getState().streaming, false, "no turn is running, so the composer unlocks");
  } finally {
    teardown();
  }
});

test("a 16-token length stop retains the partial reply and the recovery error only at settlement", () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "agent_start" });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
    process.emit({ type: "message_end", message: {
      role: "assistant", stopReason: "length", rawStopReason: "incomplete.max_output_tokens", usage: { output: 16 },
    } });
    process.emit({ type: "agent_end", willRetry: false });
    process.emit({ type: "compaction_start", reason: "overflow" });
    assert.equal(chat.getState().compacting, "overflow");
    assert.equal(chat.getState().messages.at(-1)?.isError, undefined);
    process.emit({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: false, errorMessage: "summary failed" });
    assert.equal(chat.getState().compacting, undefined);
    assert.equal(chat.getState().streaming, true);
    process.emit({ type: "agent_settled" });
    const last = chat.getState().messages.at(-1);
    assert.equal(chat.getState().streaming, false);
    assert.equal(last?.truncated, "short");
    assert.equal(last?.text, "partial");
    assert.equal(last?.isError, true);
    assert.equal(last?.errorText, en["agent.outputBudgetLow"]);
    assert.equal(last?.errorDetail, "summary failed");
    assert.equal(useExtUi.getState().toasts.length, 0);

    process.emit({ type: "compaction_start", reason: "manual" });
    process.emit({ type: "compaction_end", reason: "manual", aborted: true });
    assert.equal(chat.getState().messages.at(-1)?.truncated, "short");
    process.emit({ type: "compaction_start", reason: "manual" });
    process.emit({ type: "compaction_end", reason: "manual", aborted: false, result: { tokensBefore: 124458 } });
    assert.equal(chat.getState().messages.at(-1)?.truncated, undefined);
    assert.equal(chat.getState().messages.at(-1)?.text, "partial");
  } finally { teardown(); }
});

test("a successful automatic length retry produces no truncation error or duplicate send", () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "agent_start" });
    process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length" } });
    process.emit({ type: "compaction_start", reason: "overflow" });
    process.emit({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true, result: {} });
    assert.equal(chat.getState().streaming, true);
    process.emit({ type: "agent_start" });
    process.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "complete" } });
    process.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    process.emit({ type: "agent_settled" });
    assert.equal(chat.getState().messages.at(-1)?.text, "complete");
    assert.ok(!chat.getState().messages.some((m) => m.isError || m.truncated));
    assert.equal(useExtUi.getState().toasts.length, 0);
    assert.equal(process.sent.length, 0);
  } finally { teardown(); }
});

test("ordinary length stops and aborted recovery do not imply an exhausted context window", () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "agent_start" });
    process.emit({ type: "message_end", message: {
      role: "assistant", stopReason: "length", rawStopReason: "incomplete.max_output_tokens", usage: { output: 16384 },
    } });
    process.emit({ type: "agent_settled" });
    assert.equal(chat.getState().messages.at(-1)?.truncated, "length");
    assert.equal(chat.getState().messages.at(-1)?.errorText, en["agent.outputTruncated"]);
    process.emit({ type: "agent_start" });
    process.emit({ type: "message_end", message: { role: "assistant", stopReason: "length" } });
    process.emit({ type: "compaction_start", reason: "overflow" });
    process.emit({ type: "compaction_end", aborted: true });
    process.emit({ type: "agent_settled", aborted: true });
    assert.equal(chat.getState().messages.at(-1)?.isError, undefined);
    assert.equal(chat.getState().compacting, undefined);
    assert.equal(chat.getState().streaming, false);
  } finally { teardown(); }
});

test("automatic compaction notices follow their task and ignore stale or malformed results", () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "compaction_start", reason: "threshold" });
    const running = chat.getState().compactionNotice;
    assert.equal(running?.phase, "running");
    assert.equal(running?.reason, "threshold");
    chat.getState().dismissCompaction();
    process.emit({ type: "compaction_end", reason: "manual", aborted: true });
    assert.equal(chat.getState().compactionNotice, running);
    process.emit({ type: "compaction_end", reason: "threshold", result: {
      tokensBefore: -3, estimatedTokensAfter: "1000", summary: "secret",
    } });
    const done = chat.getState().compactionNotice;
    assert.equal(done?.phase, "success");
    assert.equal(done?.startedAt, running?.startedAt);
    assert.equal(typeof done?.endedAt, "number");
    assert.equal(done?.tokensBefore, undefined);
    assert.equal(done?.estimatedTokensAfter, undefined);
    assert.equal(useExtUi.getState().toasts.length, 0);
    process.emit({ type: "compaction_start", reason: "overflow" });
    process.emit({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 30 });
    assert.equal(chat.getState().activeRetries.size, 1);
    process.emit({ type: "compaction_end", errorMessage: "provider unavailable" });
    assert.equal(chat.getState().activeRetries.size, 0);
    assert.equal(chat.getState().compactionNotice?.error, "provider unavailable");
    assert.equal(chat.getState().compactionNotice?.phase, "failed");
    chat.getState().clear();
    process.emit({ type: "compaction_end", reason: "overflow", aborted: true });
    assert.equal(chat.getState().compactionNotice, undefined);
  } finally { teardown(); }
});

test("manual compaction blocks prompt paths and leaves Stop available without a streaming turn", async () => {
  const { process, chat } = setup();
  try {
    process.emit({ type: "compaction_start", reason: "manual" });
    assert.equal(chat.getState().compacting, "manual");
    await chat.getState().send("blocked");
    await chat.getState().steer("blocked");
    await chat.getState().followUp("blocked");
    assert.equal(process.sent.length, 0);
    assert.equal(chat.getState().messages.length, 0);
    await chat.getState().abort();
    assert.deepEqual(process.sent.map((c) => c.type), ["clear_queue", "abort"]);
    assert.equal(chat.getState().compacting, undefined);
    assert.equal(chat.getState().compactionNotice?.phase, "cancelled");
    process.emit({ type: "compaction_start", reason: "threshold" });
    chat.getState().load([]);
    assert.equal(chat.getState().compacting, undefined);
    assert.equal(chat.getState().compactionNotice, undefined);
  } finally { teardown(); }
});

test("agent_settled still wins over late content", () => {
  const { process, chat } = setup();
  try {
    chat.setState({ streaming: false, messages: [] });
    process.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "token" },
    });
    assert.equal(chat.getState().streaming, true);

    // pi emits this from the agent run's `finally`, i.e. strictly after all
    // content for the run — so settling must not be resurrectable.
    process.emit({ type: "agent_settled" });
    assert.equal(chat.getState().streaming, false);
    assert.deepEqual(chat.getState().queue, []);
  } finally {
    teardown();
  }
});


test("handled command releases the composer without waiting for an agent run", async () => {
  const { process, chat } = setup();
  try {
    process.deferPromptResponse = true;
    const sent = chat.getState().send("/extension-command");
    const prompt = process.sent.find((c) => c.type === "prompt");
    assert.ok(prompt);
    process.emit({ type: "response", command: "prompt", id: prompt.id, success: true, data: { disposition: "handled" } });
    await sent;
    assert.equal(chat.getState().streaming, false);
    assert.equal(chat.getState().messages.some((m) => m.isError), false);
  } finally { teardown(); }
});

test("live codemode results attach media and duration to the matching tool only", async () => {
  const { process, chat } = setup();
  try {
    await chat.getState().send("image");
    process.emit({ type: "agent_start" });
    for (const toolCallId of ["a", "b"]) process.emit({ type: "tool_execution_start", toolName: "codemode", toolCallId });
    process.emit({ type: "tool_execution_end", toolName: "codemode", toolCallId: "b", durationMs: 14,
      isError: false, result: { content: [{ type: "image", mimeType: "image/png", data: "aW1n" }] } });
    const calls = chat.getState().messages.flatMap((m) => m.tools);
    assert.equal(calls[0].images, undefined);
    assert.deepEqual(calls[1].images, ["data:image/png;base64,aW1n"]);
    assert.equal(calls[1].durationMs, 14);
    assert.equal(calls[1].status, "done");
  } finally { teardown(); }
});

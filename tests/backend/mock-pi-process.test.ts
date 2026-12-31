import assert from "node:assert/strict";
import test from "node:test";

import { MockPiProcessPort } from "../../src/lib/backend/mock/pi-process";
import type { PiEvent } from "../../src/lib/pi/protocol";

function subscribe(process: MockPiProcessPort): PiEvent[] {
  const events: PiEvent[] = [];
  process.onLine((line) => events.push(JSON.parse(line) as PiEvent));
  return events;
}

function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error("mock event timeout"));
      setTimeout(poll, 10);
    };
    poll();
  });
}

test("browser mock preserves queueing across stop and restart", async () => {
  const process = new MockPiProcessPort();
  const events = subscribe(process);
  await process.start({ cwd: "D:/first" });
  await process.stop();
  await process.start({ cwd: "D:/second", resumePath: "session-2" });

  await waitFor(() => events.some((event) =>
    event.type === "session" && event.id === "session-2" && event.cwd === "D:/second"
  ));

  await process.send({ type: "follow_up", message: "after restart" });
  await waitFor(() => events.some((event) =>
    event.type === "queue_update" && Array.isArray(event.followUp)
  ));
});

test("idle direct commands only queue, while a prompt with streamingBehavior starts a run", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new MockPiProcessPort();
  const events = subscribe(process);
  await process.start();
  await process.send({ type: "steer", message: "one" });
  await process.send({ type: "follow_up", message: "two" });
  await process.send({ type: "get_state" });
  context.mock.timers.tick(1000);
  assert.equal(events.some((event) => event.type === "agent_start"), false);
  const replies = events.filter((event) => event.type === "response");
  assert.deepEqual(replies.slice(0, 2).map((event) => event.data), [
    { disposition: "queued" }, { disposition: "queued" },
  ]);
  assert.equal((replies[2].data as { pendingMessageCount: number }).pendingMessageCount, 2);
  await process.send({ type: "clear_queue" });
  await process.send({ type: "prompt", id: "idle", message: "start", streamingBehavior: "steer" });
  context.mock.timers.tick(10);
  assert.deepEqual(events.filter((event) => event.type === "response").slice(-2).map((event) => event.data), [
    { steering: ["one"], followUp: ["two"] }, { disposition: "started" },
  ]);
  assert.equal(events.filter((event) => event.type === "agent_start").length, 1);
  await process.stop();
});

test("busy prompts queue once and steering takes priority over follow-up", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new MockPiProcessPort();
  const events = subscribe(process);
  await process.start();
  await process.send({ type: "prompt", id: "first", message: "start", streamingBehavior: "followUp" });
  await process.send({ type: "prompt", id: "next", message: "later", streamingBehavior: "followUp" });
  await process.send({ type: "prompt", id: "now", message: "first priority", streamingBehavior: "steer" });
  context.mock.timers.tick(10);
  assert.deepEqual(events.filter((event) => event.type === "response").map(({ id, data }) => [id, data]), [
    ["first", { disposition: "started" }],
    ["next", { disposition: "queued" }],
    ["now", { disposition: "queued" }],
  ]);
  assert.equal(events.filter((event) => event.type === "agent_start").length, 1);
  assert.deepEqual(events.filter((event) => event.type === "queue_update").at(-1), {
    type: "queue_update", steering: ["first priority"], followUp: ["later"],
  });
  for (let i = 0; i < 300; i++) context.mock.timers.tick(30);
  const users = events.filter((event) => event.type === "message_start").map((event) => event.message).filter(Boolean);
  assert.deepEqual(users, ["first priority", "later"].map((text) => ({
    role: "user", content: [{ type: "text", text }],
  })));
  assert.equal(events.filter((event) => event.type === "agent_settled").length, 1);
  assert.deepEqual(events.filter((event) => event.type === "queue_update").at(-1), {
    type: "queue_update", steering: [], followUp: [],
  });
});

test("clear and abort cancel old callbacks before a new prompt or process restart", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new MockPiProcessPort();
  const events = subscribe(process);
  await process.start();
  await process.send({ type: "prompt", message: "start" });
  await process.send({ type: "prompt", message: "withdraw", streamingBehavior: "followUp" });
  context.mock.timers.tick(10);
  await process.send({ type: "clear_queue" });
  await process.send({ type: "abort" });
  await process.send({ type: "prompt", message: "responses-final-only", streamingBehavior: "followUp" });
  context.mock.timers.tick(10);
  assert.deepEqual(events.filter((event) => event.type === "agent_settled").map((event) => event.aborted), [true, undefined]);
  events.length = 0;
  for (let i = 0; i < 100; i++) context.mock.timers.tick(30);
  assert.equal(events.length, 0);
  await process.send({ type: "prompt", message: "subagent" });
  await process.stop();
  await process.start({ resumePath: "new-session" });
  for (let i = 0; i < 100; i++) context.mock.timers.tick(100);
  assert.deepEqual(events.map((event) => event.type), ["session"]);
});

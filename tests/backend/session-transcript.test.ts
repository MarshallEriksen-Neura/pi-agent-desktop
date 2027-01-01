import assert from "node:assert/strict";
import test from "node:test";
import {
  activeSessionBranch,
  nativeSnapshotFromJsonl,
  preserveTranscriptRowKeys,
  SessionTranscriptError,
  sessionEntriesToChatMessages,
  transcriptRowKey,
  type PiEntriesSnapshot,
} from "../../src/lib/pi/session-transcript";
import type { ChatMessage } from "../../src/lib/pi/chat";

test("native hydration preserves provisional UI keys without replacing Pi entry IDs", () => {
  const native = sessionEntriesToChatMessages({ leafId: "u2", entries: [
    entry("u1", null, { role: "user", content: "continue" }),
    entry("a1", "u1", { role: "assistant", content: [{ type: "toolCall", id: "tool", name: "read" }] }),
    entry("u2", "a1", { role: "user", content: "continue" }),
  ] });
  const cached = native.map((message, i) => ({ ...message, id: `msg-${i + 1}` }));
  cached[1].tools = [{ ...cached[1].tools[0], status: "error" }];
  const restored = preserveTranscriptRowKeys(native, cached);
  assert.deepEqual(restored.map((m) => m.id), ["u1", "a1", "u2"]);
  assert.deepEqual(restored.map(transcriptRowKey), ["msg-1", "msg-2", "msg-3"]);
  assert.equal(restored[1].tools[0].status, "running");
  assert.equal(JSON.stringify(restored), JSON.stringify(native), "UI aliases are not persisted");
  const rpc = preserveTranscriptRowKeys(native, restored.map((m) => ({ ...m })));
  assert.deepEqual(rpc.map(transcriptRowKey), restored.map(transcriptRowKey));
});

test("a different branch, changed attachment or tool, and reserved native IDs cannot steal UI keys", () => {
  const user: ChatMessage = { id: "u", role: "user", text: "again", tools: [], thinking: "", streaming: false };
  const assistant: ChatMessage = {
    ...user, id: "a", role: "assistant", text: "", tools: [{ id: "read", name: "read", status: "done" }],
  };
  const cached = [{ ...user, id: "msg-1" }, { ...assistant, id: "msg-2" }];
  for (const changed of [
    { ...user, text: "different" }, { ...user, images: ["new-attachment"] },
  ]) {
    assert.deepEqual(preserveTranscriptRowKeys([changed, assistant], cached).map(transcriptRowKey), ["u", "a"]);
  }
  const changedTool = { ...assistant, tools: [{ ...assistant.tools[0], id: "other" }] };
  assert.deepEqual(preserveTranscriptRowKeys([user, changedTool], cached).map(transcriptRowKey), ["msg-1", "a"]);
  assert.equal(transcriptRowKey(preserveTranscriptRowKeys([user], [{ ...user, id: "other-native" }])[0]), "u");
  const collision = preserveTranscriptRowKeys([user, { ...assistant, id: "msg-1" }], cached);
  assert.deepEqual(collision.map(transcriptRowKey), ["u", "msg-1"]);
});

function entry(
  id: string,
  parentId: string | null,
  message: Record<string, unknown>,
  timestamp = "2026-01-02T03:04:05.000Z"
) {
  return { type: "message", id, parentId, timestamp, message };
}

test("restores a short output stop through context edits until compaction or a new answer", () => {
  const entries = [
    entry("u", null, { role: "user", content: "continue" }),
    entry("a", "u", {
      role: "assistant", content: "partial", stopReason: "length",
      rawStopReason: "incomplete.max_output_tokens", usage: { output: 16 },
    }),
    { type: "context_edit", id: "e", parentId: "a", targetId: "a", replacement: null },
  ];
  const last = sessionEntriesToChatMessages({ entries, leafId: "e" }).at(-1);
  assert.equal(last?.text, "partial");
  assert.equal(last?.truncated, "short");
  assert.equal(last?.isError, true);
  for (const next of [
    { type: "compaction", id: "next", parentId: "e", summary: "checkpoint" },
    entry("next", "e", { role: "assistant", content: "complete", stopReason: "stop" }),
  ]) {
    const restored = sessionEntriesToChatMessages({ entries: [...entries, next], leafId: "next" });
    assert.ok(!restored.some((m) => m.truncated || m.isError));
  }
});

test("restores bounded raster image results without trusting file paths or active content", () => {
  const img = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  const messages = sessionEntriesToChatMessages({ leafId: "res", entries: [
    entry("call", null, { role: "assistant", content: [{ type: "toolCall", name: "codemode", id: "i", arguments: {} }] }),
    entry("res", "call", { role: "toolResult", toolCallId: "i", content: [
      { type: "text", text: "[Image saved to /private/file]" }, img, { ...img, mimeType: "image/svg+xml" },
      { ...img, data: "file:///private/file" }, img,
    ] }),
  ] });
  assert.deepEqual(messages[0].tools[0].images, Array(2).fill("data:image/png;base64," + img.data));
});

test("follows leafId through the active branch instead of flattening siblings", () => {
  const snapshot: PiEntriesSnapshot = {
    entries: [
      { type: "session", version: 3, id: "session-id" },
      entry("u1", null, { role: "user", content: "root", timestamp: 1 }),
      entry("old", "u1", { role: "assistant", content: [{ type: "text", text: "old branch" }], timestamp: 2 }),
      entry("new", "u1", { role: "assistant", content: [{ type: "text", text: "active branch" }], timestamp: 3 }),
    ],
    leafId: "new",
  };

  assert.deepEqual(activeSessionBranch(snapshot).map((value) => value.id), ["u1", "new"]);
  assert.deepEqual(sessionEntriesToChatMessages(snapshot).map((value) => value.text), [
    "root",
    "active branch",
  ]);
});

test("ignores Pi system messages when restoring the active branch", () => {
  const snapshot: PiEntriesSnapshot = {
    entries: [
      entry("system", null, { role: "system", content: "runtime instructions" }),
      entry("u1", "system", { role: "user", content: "hello" }),
      entry("a1", "u1", { role: "assistant", content: "world" }),
    ],
    leafId: "a1",
  };

  assert.deepEqual(sessionEntriesToChatMessages(snapshot).map((value) => value.text), ["hello", "world"]);
});


test("keeps original branch messages across compaction and ignores summary metadata", () => {
  const snapshot: PiEntriesSnapshot = {
    entries: [
      entry("u1", null, { role: "user", content: "before", timestamp: 1 }),
      entry("a1", "u1", { role: "assistant", content: "answer", timestamp: 2 }),
      {
        type: "compaction",
        id: "c1",
        parentId: "a1",
        timestamp: "2026-01-02T03:04:06.000Z",
        summary: "summary for model context",
        firstKeptEntryId: "a1",
      },
      {
        type: "branch_summary",
        id: "b1",
        parentId: "c1",
        timestamp: "2026-01-02T03:04:07.000Z",
        summary: "abandoned branch summary",
      },
      entry("u2", "b1", { role: "user", content: "after", timestamp: 3 }),
    ],
    leafId: "u2",
  };

  assert.deepEqual(sessionEntriesToChatMessages(snapshot).map((value) => value.text), [
    "before",
    "answer",
    "after",
  ]);
});

test("maps text, images, thinking and completed/error tool activity", () => {
  const snapshot: PiEntriesSnapshot = {
    entries: [
      entry("u1", null, {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          { type: "image", data: "abc", mimeType: "image/png" },
        ],
        timestamp: 10,
      }),
      entry("a1", "u1", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reason" },
          { type: "text", text: "working" },
          { type: "toolCall", id: "call-1", name: "replace", arguments: { path: "a.ts" } },
          { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "false" } },
        ],
        timestamp: 11,
      }),
      entry("r1", "a1", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "replace",
        content: [{ type: "text", text: "ok" }],
        details: {
          metrics: { classification: "applied", added_lines: 7, removed_lines: 2 },
        },
        isError: false,
        timestamp: 12,
      }),
      entry("r2", "r1", {
        role: "toolResult",
        toolCallId: "call-2",
        toolName: "bash",
        content: [{ type: "text", text: "failed" }],
        isError: true,
        timestamp: 13,
      }),
    ],
    leafId: "r2",
  };

  const converted = sessionEntriesToChatMessages(snapshot);
  assert.deepEqual(converted[0]?.images, ["data:image/png;base64,abc"]);
  assert.equal(converted[1]?.thinking, "reason");
  assert.deepEqual(converted[1]?.tools?.map(({ id, name, args, status }) => ({ id, name, args, status })), [
    { id: "call-1", name: "replace", args: { path: "a.ts" }, status: "done" },
    { id: "call-2", name: "bash", args: { command: "false" }, status: "error" },
  ]);
  assert.deepEqual(converted[1]?.tools?.[0]?.diffStat, { added: 7, removed: 2, at: 0 });
});

test("rejects a broken active branch instead of presenting an empty conversation", () => {
  assert.throws(
    () => activeSessionBranch({ entries: [], leafId: "missing" }),
    (error: unknown) =>
      error instanceof SessionTranscriptError && /missing entry missing/.test(error.message)
  );
});

test("native JSONL fast path mirrors Pi leaf selection for v3 sessions", () => {
  const snapshot = nativeSnapshotFromJsonl(
    [
      JSON.stringify({ type: "session", version: 3, id: "session-id", cwd: "C:/project" }),
      JSON.stringify(entry("u1", null, { role: "user", content: "hello" })),
      JSON.stringify({
        type: "model_change",
        id: "m1",
        parentId: "u1",
        timestamp: "2026-01-02T03:04:06.000Z",
        provider: "openai",
        modelId: "test",
      }),
    ].join("\n")
  );

  assert.equal(snapshot.leafId, "m1");
  assert.deepEqual(snapshot.entries.map((value) => value.type), ["message", "model_change"]);
});

test("native JSONL fast path defers unknown session versions to Pi RPC", () => {
  assert.throws(
    () =>
      nativeSnapshotFromJsonl(
        [
          JSON.stringify({ type: "session", version: 4, id: "future-session", cwd: "C:/project" }),
          JSON.stringify(entry("u1", null, { role: "user", content: "future" })),
        ].join("\n")
      ),
    (error: unknown) =>
      error instanceof SessionTranscriptError && /Unsupported native Pi session version 4/.test(error.message)
  );
});

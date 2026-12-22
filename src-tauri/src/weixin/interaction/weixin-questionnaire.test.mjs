import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";
import weixinQuestionnaire from "./weixin-questionnaire.js";

const questions = [
  {
    question: "选择主题",
    multiSelect: true,
    options: [{ label: "科技", recommended: true }, { label: "人文" }],
  },
  {
    question: "补充要求",
    options: [],
  },
];

function setup() {
  let tool;
  let beforeStart;
  const events = new Map();
  const commands = new Map();
  weixinQuestionnaire({
    registerTool(value) {
      tool = value;
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(event, handler) {
      events.set(event, handler);
      if (event === "before_agent_start") beforeStart = handler;
    },
  });
  return { tool, beforeStart, events, commands };
}

test("one RPC input contains the complete questionnaire and returns selected labels", async () => {
  const { tool } = setup();
  const signal = new AbortController().signal;
  let requests = 0;
  const response = await tool.execute("test", { questions }, signal, undefined, {
    ui: {
      input(_title, placeholder, options) {
        requests += 1;
        assert.equal(options.signal, signal);
        const prefix = "pi-weixin-questionnaire-v1:";
        assert.ok(placeholder.startsWith(prefix));
        assert.deepEqual(JSON.parse(placeholder.slice(prefix.length)), { questions });
        return JSON.stringify({ answers: [
          { selected: [0, 1] },
          { selected: [], custom: "只看公开内容" },
        ] });
      },
    },
  });
  assert.equal(requests, 1);
  assert.deepEqual(response.details, {
    cancelled: false,
    answers: [
      { question: "选择主题", selected: ["科技", "人文"] },
      { question: "补充要求", selected: [], custom: "只看公开内容" },
    ],
  });
});

test("rejects stale or malformed selections and preserves cancellation", async () => {
  const { tool } = setup();
  for (const reply of [
    '{"answers":[{"selected":[0]}]}',
    '{"answers":[{"selected":[0,0]},{"selected":[],"custom":"细节"}]}',
    '{"answers":[{"selected":[2]},{"selected":[],"custom":"细节"}]}',
  ]) {
    const response = await tool.execute("test", { questions }, undefined, undefined, {
      ui: { input: () => reply },
    });
    assert.deepEqual(response.details, { error: "invalid_questionnaire_response", answers: [] });
  }
  const response = await tool.execute("test", { questions }, undefined, undefined, {
    ui: { input: () => undefined },
  });
  assert.deepEqual(response.details, { cancelled: true, answers: [] });
});

test("prefers the Weixin questionnaire when both tools are active for this run", () => {
  const { tool, beforeStart } = setup();
  const options = { selectedTools: ["read", "ask_user_question", tool.name] };
  beforeStart({ systemPromptOptions: options });
  assert.deepEqual(options.selectedTools, ["read", tool.name]);
  options.selectedTools = ["read", "ask_user_question"];
  beforeStart({ systemPromptOptions: options });
  assert.deepEqual(options.selectedTools, ["read", "ask_user_question"]);
});

test("Weixin attachment transport stages bytes outside the workspace and supplies Pi image input", async () => {
  const { events, commands } = setup();
  const command = commands.get("pi-weixin-attachment-v1");
  const token = "7".repeat(32);
  const replies = [];
  const ctx = { ui: { notify: (message) => replies.push(message) } };
  const image = "iVBORw0KGgo=";
  const wire = Buffer.from(JSON.stringify([
    { name: "../../draft.txt", mime: null, data: Buffer.from("sample text").toString("base64") },
    { name: "photo.png", mime: "image/png", data: image },
  ]));
  const parts = [wire.subarray(0, 35), wire.subarray(35)];
  const send = (i, chunk) => command.handler(token + " " + i + " " + chunk.toString("base64"), ctx);
  try {
    await send(1, parts[1]);
    assert.equal(replies.length, 0);
    await send(0, parts[0]);
    await send(1, parts[1]);
    assert.equal(replies.length, 2);
    const result = events.get("input")({ source: "rpc", text: "pi-weixin-attachment-v1:" + token + "\nInspect" }, ctx);
    assert.equal(result.action, "transform");
    assert.ok(result.text.startsWith("Inspect\n"));
    assert.ok(!result.text.includes(image));
    const [textPath, imagePath] = result.text.split("\n").slice(-2).map(line => JSON.parse(line));
    assert.equal(readFileSync(textPath, "utf8"), "sample text");
    assert.ok(!textPath.includes(".."));
    assert.ok(existsSync(imagePath));
    assert.deepEqual(result.images, [{ type: "image", mimeType: "image/png", data: image }]);
    assert.deepEqual(events.get("input")({ source: "rpc", text: "pi-weixin-attachment-v1:" + token + "\nReplay" }, ctx), { action: "handled" });
    events.get("session_shutdown")();
    assert.equal(existsSync(textPath), false);
  } finally {
    events.get("session_shutdown")();
  }
});

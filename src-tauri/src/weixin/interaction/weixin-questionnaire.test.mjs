import assert from "node:assert/strict";
import test from "node:test";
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
  weixinQuestionnaire({
    registerTool(value) {
      tool = value;
    },
    on(event, handler) {
      assert.equal(event, "before_agent_start");
      beforeStart = handler;
    },
  });
  return { tool, beforeStart };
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

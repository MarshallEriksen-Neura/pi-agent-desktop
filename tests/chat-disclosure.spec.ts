import assert from "node:assert/strict";
import test from "node:test";
import type { ChatMessage } from "../src/lib/pi/chat";

test("thought and tool heights stay consistent across virtual row remounts", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup } = await import("@testing-library/react");
  const { createElement } = await import("react");
  const { useChatDisclosure } = await import("../src/lib/pi/chat-disclosure");
  const { MessageBubble } = await import("../src/components/MessageBubble");
  const { preserveTranscriptRowKeys } = await import("../src/lib/pi/session-transcript");
  const message: ChatMessage = {
    id: "msg-1", role: "assistant", text: "", thinking: "long reasoning", streaming: false,
    tools: [{ id: "cmd", name: "bash", status: "done", args: { command: "echo hello" } }],
  };
  function Panel({ task, row }: { task: string; row?: ChatMessage }) {
    const disclosureState = useChatDisclosure(task);
    return row ? createElement(MessageBubble, {
      key: task, m: row, disclosureState, animateIn: false,
    }) : null;
  }
  try {
    const view = (row?: ChatMessage, task = "one") => createElement(Panel, { task, row });
    const ui = render(view(message));
    const thought = () => ui.container.querySelector(".ai-elements-reasoning-trigger")!;
    const tool = () => ui.container.querySelector(".ai-elements-tool-header")!;
    const check = (reasoning: boolean, command: boolean) => {
      assert.equal(thought().getAttribute("aria-expanded"), String(reasoning));
      assert.equal(tool().getAttribute("aria-expanded"), String(command));
    };
    check(true, false);
    fireEvent.click(thought());
    fireEvent.click(tool());
    check(false, true);
    ui.rerender(view());
    const [native] = preserveTranscriptRowKeys([{ ...message, id: "native" }], [message]);
    ui.rerender(view(native));
    check(false, true);
    ui.rerender(view(message, "two"));
    check(true, false);
    ui.rerender(view({ ...message, streaming: true }, "three"));
    check(true, false);
    fireEvent.click(thought());
    ui.rerender(view(undefined, "three"));
    ui.rerender(view({ ...message, streaming: true }, "three"));
    check(false, false);
    ui.rerender(view({ ...message, streaming: true }, "four"));
    ui.rerender(view(message, "four"));
    check(false, false);
    ui.rerender(view(undefined, "four"));
    ui.rerender(view(message, "four"));
    check(false, false);
  } finally {
    cleanup();
    await GlobalRegistrator.unregister();
  }
});

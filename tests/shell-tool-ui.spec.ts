import assert from "node:assert/strict";
import test from "node:test";
import type { ChatToolCall } from "../src/lib/pi/chat";

test("shell cards preview the running command and retain the full script after completion", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, fireEvent, cleanup }, React, { MessageBubble }] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/components/MessageBubble"),
  ]);
  try {
    const card = (tool: ChatToolCall) => React.createElement(MessageBubble, {
      animateIn: false,
      m: { id: "reply", role: "assistant", text: "", thinking: "", streaming: false, tools: [tool] },
    });
    const command = "git status --short\n  echo '<done>'";
    const bash = { id: "a", name: "bash", args: { command, timeout: 120000 } };
    const ui = render(card({ ...bash, status: "running" }));
    const header = () => ui.getByRole("button", { expanded: false });
    assert.match(header().textContent!, /git status --short/);
    ui.rerender(card({ ...bash, status: "done" }));
    assert.match(header().textContent!, /git status --short/);
    fireEvent.click(header());
    assert.equal(ui.container.querySelector(".ai-elements-tool-content code")?.textContent, command);
    assert.doesNotMatch(ui.container.textContent!, /No additional details|120000/);

    ui.rerender(card({ id: "b", name: "pwsh", args: { script: "Get-Date" }, status: "error" }));
    assert.match(header().textContent!, /PS> Get-Date/);
    ui.rerender(card({ id: "c", name: "shell", args: { cmd: "pwd", cwd: "/repo" }, status: "done" }));
    assert.ok(header().textContent?.includes("$ pwd"));
    fireEvent.click(header());
    assert.ok(ui.getByText("cwd: /repo"));

    const { sessionEntriesToChatMessages } = await import("../src/lib/pi/session-transcript");
    const [restored] = sessionEntriesToChatMessages({ leafId: "result", entries: [
      { type: "message", id: "call", parentId: null, message: { role: "assistant", content: [
        { type: "toolCall", id: "saved", name: "bash", arguments: { command: "git log -1" } },
      ] } },
      { type: "message", id: "result", parentId: "call", message: { role: "toolResult", toolCallId: "saved", content: [] } },
    ] });
    ui.rerender(React.createElement(MessageBubble, { m: restored, animateIn: false }));
    assert.ok(header().textContent?.includes("$ git log -1"));

    ui.rerender(card({ id: "d", name: "custom", args: { command: "hidden" }, status: "done" }));
    fireEvent.click(header());
    assert.ok(ui.getByText("No additional details"));
    assert.doesNotMatch(ui.container.textContent!, /hidden/);
  } finally {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

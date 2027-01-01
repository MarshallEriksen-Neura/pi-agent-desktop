import assert from "node:assert/strict";
import test from "node:test";

test("composer delivers each mode once and restores or discards stopped input", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
  const React = await import("react");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  container.configureBrowserBackend(createBrowserBackendPorts());
  const { MockPiProcessPort } = await import("../src/lib/backend/mock/pi-process");
  const { configurePiClientForTests, resetPiClientForTests } = await import("../src/lib/pi/client");
  const port = new MockPiProcessPort();
  configurePiClientForTests(port);
  await port.start();
  const { useChat, clearChatStores } = await import("../src/lib/pi/chat");
  const { getPiStore } = await import("../src/lib/pi/store");
  const { AgentPanel } = await import("../src/components/AgentPanel");
  const { t } = await import("../src/lib/i18n");
  const state = useChat.getState;
  getPiStore("default").setState({ status: "ready" });
  state().init();

  try {
    const ui = render(React.createElement(AgentPanel));
    const input = ui.container.querySelector("textarea")!;
    const fill = (value: string) => fireEvent.change(input, { target: { value } });
    const send = (text: string, shiftKey = false) => {
      fill(text);
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, shiftKey });
    };
    const click = (key: string) => fireEvent.click(ui.getByRole("button", { name: t(key) }));
    assert.equal(state().submittedRevision, 0);
    send("first");
    assert.equal(state().submittedRevision, 1);
    assert.equal(state().messages[0].delivery, undefined);
    send("next", true);
    send("change course");
    await waitFor(() => assert.deepEqual(state().queue.map((q) => q.kind), ["steer", "followUp"]));
    assert.equal(state().submittedRevision, 3);
    await waitFor(() => assert.equal(state().streaming, false), { timeout: 8000 });
    assert.deepEqual(state().queue, []);
    assert.equal(state().submittedRevision, 3, "streamed replies and queue echoes are not new submissions");
    const answers = state().messages.filter((m) => m.role === "assistant" && m.text);
    assert.equal(answers.length, 2);
    assert.match(answers[0].text, /steered mid-turn/);
    assert.match(answers[1].text, /ran queued follow-up/);
    assert.deepEqual(state().messages.filter((m) => m.role === "user").map((m) => m.text),
      ["first", "change course", "next"]);

    send("second");
    click("composer.deliveryQueue");
    send("save this");
    await waitFor(() => assert.equal(state().queue[0]?.kind, "followUp"));
    fill("draft");
    fireEvent.click(ui.getByTitle(t("agent.stop")));
    await ui.findByText(t("agent.recoverQueue"));
    await waitFor(() => assert.equal(state().stopping, false));
    assert.equal(state().withdrawn, "save this");
    assert.deepEqual(state().queue, []);
    click("agent.recoverQueue");
    assert.equal(input.value, "draft\n\nsave this");
    assert.equal(state().withdrawn, "");
    assert.equal(state().streaming, false);

    send("third");
    send("discard this");
    fireEvent.click(ui.getByTitle(t("agent.stop")));
    await ui.findByText(t("agent.recoverQueue"));
    await waitFor(() => assert.equal(state().stopping, false));
    send("continue");
    assert.equal(ui.queryByText(t("agent.recoverQueue")), null);
    click("agent.showWithdrawn");
    click("agent.discardQueue");
    assert.equal(state().withdrawn, "");
    assert.equal(input.value, "");
    assert.equal(state().messages.filter((m) => m.text === "discard this").length, 1);
  } finally {
    cleanup();
    clearChatStores();
    resetPiClientForTests();
    await port.stop();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

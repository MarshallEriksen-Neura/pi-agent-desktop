import assert from "node:assert/strict";
import test from "node:test";

test("SSH composer keeps the draft until the attached session is ready", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup, act } = await import("@testing-library/react");
  const React = await import("react");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  container.configureBrowserBackend(createBrowserBackendPorts());
  const { usePi } = await import("../src/lib/pi/store");
  const { useSessions } = await import("../src/lib/pi/sessions");
  const { AgentPanel } = await import("../src/components/AgentPanel");
  const { t } = await import("../src/lib/i18n");
  try {
    useSessions.setState({ executionBinding: {
      kind: "ssh", profileId: "test", remoteCwd: "/repo", hostAlias: "example",
      profileRevision: 1, launcherProtocolVersion: 1,
    } });
    usePi.setState({ status: "connecting" });
    const ui = render(React.createElement(AgentPanel));
    const input = ui.getByPlaceholderText(t("agent.composerConnecting")) as HTMLTextAreaElement;
    const button = ui.getByRole("button", { name: t("agent.send") }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    assert.equal(input.value, "draft");
    assert.equal(button.disabled, true);
    await act(async () => { usePi.setState({ status: "ready" }); });
    assert.equal(input.value, "draft");
    assert.equal(button.disabled, false);
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await GlobalRegistrator.unregister();
  }
});

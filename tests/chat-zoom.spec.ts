import assert from "node:assert/strict";
import test from "node:test";

test("chat keeps virtual measurements unscaled while zooming message and footer content", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, cleanup, act } = await import("@testing-library/react");
  const React = await import("react");
  const { VirtuosoMockContext } = await import("react-virtuoso");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  container.configureBrowserBackend(createBrowserBackendPorts());
  const { useAppearance, FONT_SCALES } = await import("../src/lib/appearance");
  const { useChat } = await import("../src/lib/pi/chat");
  const { AgentPanel } = await import("../src/components/AgentPanel");
  try {
    useChat.getState().load([{
      id: "long", role: "assistant", text: "", thinking: "line\n".repeat(400), tools: [], streaming: false,
    }]);
    const ui = render(React.createElement(
      VirtuosoMockContext.Provider,
      { value: { viewportHeight: 800, itemHeight: 6500 } },
      React.createElement(AgentPanel),
    ));
    const scroller = ui.getByTestId("virtuoso-scroller");
    for (const fontScale of FONT_SCALES) {
      await act(async () => { useAppearance.getState().set({ fontScale }); });
      // happy-dom has no layout engine. Check the zoom at each boundary:
      // a 6500px row measured at 125% would otherwise add 1625px of blank space.
      const rootZoom = Number(document.documentElement.style.getPropertyValue("zoom") || 1);
      const scrollZoom = rootZoom * Number(scroller.style.zoom || 1);
      assert.equal(scrollZoom, 1);
      const content = scroller.querySelectorAll<HTMLElement>(".sd-measure");
      assert.equal(content.length, 2);
      for (const el of content) assert.equal(scrollZoom * Number(el.style.zoom || 1), fontScale);
    }
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await GlobalRegistrator.unregister();
  }
});

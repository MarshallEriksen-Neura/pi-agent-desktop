import assert from "node:assert/strict";
import test from "node:test";
import type { ImageGenerationRequest } from "../src/lib/pi/image-generation";

test("local composer submits the chosen image model directly even without a running chat model", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
  const React = await import("react");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  const ports = createBrowserBackendPorts();
  container.configureBrowserBackend(ports);
  const { useChat } = await import("../src/lib/pi/chat");
  const { AgentPanel } = await import("../src/components/AgentPanel");
  const { t } = await import("../src/lib/i18n");
  const id = "gpt-image-2.5-sunburst";
  const requests: ImageGenerationRequest[] = [];
  const url = "data:image/png;base64,iVBORw0KGgo=";
  ports.piConfiguration.generateImage = async (request) => {
    requests.push(request);
    return [url];
  };
  ports.piConfiguration.listImageModels = async () => [];
  await ports.piConfiguration.writeSettings("models", JSON.stringify({ providers: {
    proxy: { api: "openai-responses", baseUrl: "https://example.invalid/v1", models: [
      { id }, { id, type: "image", api: "openai-images", input: ["text", "image"] },
      { id: "tool", type: "image", api: "openai-responses-image" },
    ] },
  } }));
  try {
    const ui = render(React.createElement(AgentPanel));
    const button = (key: string) => ui.getByRole("button", { name: t(key) }) as HTMLButtonElement;
    fireEvent.click(button("agent.draw"));
    const input = ui.getByPlaceholderText(t("agent.drawPlaceholder")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "a fox" } });
    assert.ok(button("agent.send").disabled);
    fireEvent.click(button("agent.drawModel"));
    fireEvent.click(await ui.findByText("tool"));
    assert.ok(button("agent.send").disabled);
    fireEvent.change(ui.getByLabelText(t("agent.drawMainModel")), { target: { value: "main" } });
    assert.equal(button("agent.send").disabled, false);
    fireEvent.click(button("agent.drawModel"));
    fireEvent.click(await ui.findByText(id));
    fireEvent.click(button("agent.drawRatio"));
    fireEvent.click(await ui.findByText("16:9"));
    fireEvent.click(button("agent.send"));
    await waitFor(() => assert.equal(useChat.getState().messages.at(-1)?.tools[0]?.images?.[0], url));
    assert.deepEqual(requests, [{ provider: "proxy", model: id, api: "openai-images", mainModel: undefined,
      images: [], prompt: "a fox", aspectRatio: "16:9", size: undefined }]);
    assert.equal(input.value, "");
    assert.equal(useChat.getState().messages[0].text, "a fox");
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise(resolve => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

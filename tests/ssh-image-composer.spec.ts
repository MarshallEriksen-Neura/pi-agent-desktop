import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteModelSnapshot } from "../src/lib/backend/ports/model-configuration";
import type { ExecutionBinding } from "../src/lib/backend/ports/execution-target";
import type { ImageGenerationRequest } from "../src/lib/pi/image-generation";

test("SSH composer offers all seven protocols and repairs an existing image API on the correct host", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
  const React = await import("react");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  const { configureChatRecovery, resetChatRecoveryForTests } = await import("../src/lib/orchestration/chat-recovery");
  const { useSessions } = await import("../src/lib/pi/sessions");
  const { usePi } = await import("../src/lib/pi/store");
  const { useChat } = await import("../src/lib/pi/chat");
  const { t } = await import("../src/lib/i18n");
  const { IMAGE_APIS } = await import("../src/lib/pi/image-generation");
  const { AgentPanel } = await import("../src/components/AgentPanel");
  const binding: ExecutionBinding = { kind: "ssh", profileId: "fixture", profileRevision: 3,
    hostAlias: "srv007", remoteCwd: "/work", launcherProtocolVersion: 1 };
  const id = "gpt-image-2.5-sunburst";
  const snapshot: RemoteModelSnapshot = {
    scope: "global", stateToken: "state", enabledModels: { project: null, global: ["novol/main"] },
    data: { providers: { novol: { remoteManaged: true, api: "openai-responses", baseUrl: "https://example.invalid/v1", models: [
      { id }, { id: "gpt-image-2.6-sunburst" }, { id: "google/gemini-nano-banana-3" },
      { id, name: "Existing", type: "image", api: "openrouter-images", input: ["text", "image"], output: ["image"] },
    ] } } },
  };
  const ports = createBrowserBackendPorts();
  let localReads = 0;
  ports.piConfiguration.listImageModels = async () => { localReads++; return []; };
  const discoveries: string[] = [];
  ports.piConfiguration.imageCatalog = async (action, target) => {
    assert.deepEqual(target, binding);
    if (action.operation === "discover") {
      discoveries.push(action.provider);
      return { protocols: [], issues: [], models: [{ provider: "novol", id: "unlisted-art", api: "openai-images",
        generate: true, input: false, edit: false, known: true }] };
    }
    return { protocols: [{ id: "custom-studio", label: "Studio", path: "studio", body: { prompt: "$prompt" },
      resultPath: "pixels" }], issues: [], models: [
      { provider: "art-only", id: "pi-native-art", api: "native-next", generate: true, input: true, edit: true },
    ] };
  };
  const calls: Array<{ request: ImageGenerationRequest; binding?: ExecutionBinding }> = [];
  ports.piConfiguration.generateImage = async (request, _signal, binding) => {
    calls.push({ request, binding });
    if (calls.length === 1) throw Error("launcherUpgrade");
    return ["data:image/png;base64,iVBORw0KGgo="];
  };
  ports.createModelConfiguration = target => {
    assert.deepEqual(target, binding);
    return { kind: "ssh", port: {
      read: async () => structuredClone(snapshot),
      mutate: async (scope, token, changes) => {
        assert.equal(scope, "global");
        assert.equal(token, "state");
        assert.equal(changes.length, 1);
        const change = changes[0];
        if (change.kind !== "model.edit") throw Error("unexpected mutation");
        assert.equal(change.modelType, "image");
        assert.equal(change.modelId, id);
        assert.equal(change.fields.name, "Existing");
        assert.equal(change.fields.api, "openai-images");
        snapshot.data.providers.novol.models![3].api = "openai-images";
        return structuredClone(snapshot);
      },
      setEnabled: async () => { throw Error("should not edit chat selection"); },
      fetchModels: async () => [],
    } };
  };
  container.configureBrowserBackend(ports);
  configureChatRecovery({ getTarget: () => ({ executionBinding: binding }) });
  useSessions.setState({ executionBinding: binding });
  usePi.setState({ status: "ready" });
  try {
    const ui = render(React.createElement(AgentPanel));
    const button = (key: string) => ui.getByRole("button", { name: t(key) }) as HTMLButtonElement;
    const click = (key: string) => fireEvent.click(button(key));
    const pick = async (text: string) => fireEvent.click(await ui.findByText(text));
    click("agent.draw");
    click("agent.drawModel");
    await ui.findByText("google/gemini-nano-banana-3");
    await ui.findByText("pi-native-art");
    assert.deepEqual(discoveries, []);
    fireEvent.click(await ui.findByText(t("imageApi.discover")));
    fireEvent.click(await ui.findByLabelText(t("imageApi.discoverFrom", { id: "novol" })));
    await ui.findByText("unlisted-art");
    assert.deepEqual(discoveries, ["novol"]);
    await pick("gpt-image-2.6-sunburst");
    click("models.apiType");
    assert.equal(IMAGE_APIS.length, 7);
    for (const api of IMAGE_APIS) await ui.findByText(api);
    await ui.findByText("custom-studio");
    await ui.findByText("native-next");
    await pick("google-generative-ai-image");
    assert.ok(!button("agent.drawSetup").disabled);
    click("agent.drawModel");
    await pick(id);
    assert.match(button("models.apiType").textContent!, /OpenRouter/);
    click("models.apiType");
    await pick("openai-images");
    const input = ui.getByPlaceholderText(t("agent.drawPlaceholder"));
    fireEvent.change(input, { target: { value: "sunrise" } });
    assert.equal(button("agent.send").disabled, true);
    click("agent.drawUpdate");
    await waitFor(() => assert.equal(button("agent.send").disabled, false));
    click("agent.send");
    await waitFor(() => assert.equal(useChat.getState().messages.at(-1)?.errorText, t("imageError.launcherUpgrade")));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.prompt, "sunrise");
    assert.equal(calls[0].request.api, "openai-images");
    assert.equal("targetKey" in calls[0].request, false);
    assert.deepEqual(calls[0].binding, binding);
    await useChat.getState().retryLast();
    assert.deepEqual(calls[1], calls[0]);
    assert.equal(useChat.getState().messages.at(-1)?.tools[0].images?.length, 1);
    assert.equal(localReads, 0);
  } finally {
    cleanup();
    resetChatRecoveryForTests();
    container.resetBackendContainerForTests();
    await new Promise(resolve => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

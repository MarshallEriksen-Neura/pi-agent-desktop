import assert from "node:assert/strict";
import test from "node:test";
import { completeProviderThinking, fillThinking, indexThinkingModels, type ThinkingModel } from "../src/lib/pi/thinking-catalog";
import { remoteModelChanges } from "../src/lib/backend/ports/model-configuration";

const opus: ThinkingModel = {
  provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-8", reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh", max: "max" }, compat: { forceAdaptiveThinking: true },
};
const sol: ThinkingModel = {
  provider: "openai", api: "openai-responses", id: "gpt-5.6-sol", reasoning: true,
  thinkingLevelMap: { off: "none", minimal: null, xhigh: "xhigh", max: "max" },
};
const sonnet = { ...opus, id: "claude-sonnet-4-6", thinkingLevelMap: { max: "max" } };
const catalog = indexThinkingModels([opus, sol, sonnet]);

test("match exact IDs and protocols, preferring the named provider then the native one", () => {
  const other = { ...opus, provider: "gateway", thinkingLevelMap: { xhigh: null } };
  const lookup = indexThinkingModels([other, opus, { ...other, provider: "another" }]);
  assert.equal(lookup("gateway", opus.api, opus.id), other);
  assert.equal(lookup("proxy", opus.api, opus.id), opus);
  assert.equal(lookup("proxy", "openai-completions", opus.id), undefined);
  assert.equal(lookup("proxy", opus.api, opus.id + ":batch"), undefined);
  assert.equal(lookup("proxy", undefined, opus.id), undefined);
  assert.equal(indexThinkingModels([other, { ...other, provider: "another" }])("proxy", opus.api, opus.id), undefined);
});

test("fill only missing thinking fields and preserve null, false, model overrides and non-chat models", () => {
  const provider = {
    api: opus.api, models: [
      { id: opus.id, compat: { supportsStrictTools: true }, maxTokens: 1234, thinkingLevelMap: { xhigh: null, high: "custom" } },
      { id: sol.id, api: sol.api, reasoning: true }, { id: sonnet.id, reasoning: false },
      { id: opus.id, type: "image" as const }, { id: "unknown" },
    ], modelOverrides: { [sol.id]: { thinkingLevelMap: { max: null } } },
  };
  const { count, models } = completeProviderThinking("custom", provider, catalog);
  assert.equal(count, 2);
  assert.deepEqual(models[0], { id: opus.id, maxTokens: 1234, reasoning: true,
    compat: { supportsStrictTools: true, forceAdaptiveThinking: true },
    thinkingLevelMap: { high: "custom", xhigh: null, max: "max" } });
  assert.deepEqual(models[1].thinkingLevelMap, { off: "none", minimal: null, xhigh: "xhigh" });
  assert.deepEqual(models.slice(2), provider.models.slice(2));
  assert.equal(completeProviderThinking("custom", { ...provider, models }, catalog).count, 0);
  assert.deepEqual(fillThinking({ id: sonnet.id }, {}, sonnet).thinkingLevelMap, { max: "max" });
  assert.deepEqual(fillThinking({ id: opus.id }, { compat: { forceAdaptiveThinking: false } }, opus),
    { id: opus.id, reasoning: true });
});

test("SSH sends only changed thinking flags and clears them individually", () => {
  const before = { providers: { proxy: {
    models: [{ id: opus.id, compat: { forceAdaptiveThinking: true, hidden: "secret" } }],
    modelOverrides: { m: { compat: { private: "secret", supportsMidConvoEffort: false } } },
  } } };
  const after = { providers: { proxy: {
    models: [{ id: opus.id, compat: { hidden: "sensitive", supportsMidConvoEffort: false } }],
    modelOverrides: { m: { compat: { supportsMidConvoEffort: false, forceAdaptiveThinking: true } } },
  } } };
  const changes = remoteModelChanges(before, after);
  assert.equal(changes.length, 2);
  assert.ok(changes[0].kind === "model.edit");
  assert.deepEqual(changes[0].fields.compat, { forceAdaptiveThinking: null, supportsMidConvoEffort: false });
  assert.ok(changes[1].kind === "model.capabilities");
  assert.deepEqual(changes[1].fields, { compat: { forceAdaptiveThinking: true } });
  assert.doesNotMatch(JSON.stringify(changes), /secret|sensitive|hidden|private/);
  assert.deepEqual(remoteModelChanges(before, before), []);
});

test("models page automatically fills existing entries, imports matches, and saves manual overrides", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, waitFor, fireEvent, cleanup }, React, browser, container, page] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/lib/backend/composition/browser"),
    import("../src/lib/backend/composition/container"), import("../src/app/models/page"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  const config = ports.piConfiguration;
  config.listThinkingModels = async () => [opus, sol, sonnet];
  config.fetchModels = async () => [opus.id, sonnet.id, "unknown"];
  container.configureBrowserBackend(ports);
  const stored = async () => JSON.parse((await config.readSettings("models")).content).providers.proxy.models;
  try {
    const existing = { id: opus.id, compat: { supportsStrictTools: true }, thinkingLevelMap: { minimal: null } };
    await config.writeSettings("models", JSON.stringify({ providers: { proxy: {
      api: opus.api, baseUrl: "https://example.test", models: [existing],
    } } }), null);
    const ui = render(React.createElement(page.default));
    const click = async (name: string | RegExp) => fireEvent.click(await ui.findByRole("button", { name }));
    await ui.findByTitle(opus.id);
    assert.equal(ui.queryByRole("button", { name: /Fill thinking settings from Pi/ }), null);
    await waitFor(async () => assert.equal((await stored())[0].compat.forceAdaptiveThinking, true));
    await click("Edit model capabilities for " + opus.id);
    fireEvent.change(await ui.findByLabelText("Claude adaptive thinking"), { target: { value: "false" } });
    assert.ok(ui.getByText(/In budget mode/));
    fireEvent.change(ui.getByLabelText("Override mode for X-High"), { target: { value: "unsupported" } });
    await click("Save changes");
    await waitFor(async () => assert.deepEqual((await stored())[0], {
      id: opus.id, reasoning: true, compat: { supportsStrictTools: true, forceAdaptiveThinking: false },
      thinkingLevelMap: { minimal: null, xhigh: null, max: "max" },
    }));
    await click("Fetch model list");
    await click(/Add 2 .*remove 0/);
    await waitFor(async () => assert.deepEqual((await stored()).slice(1), [
      { id: sonnet.id, name: sonnet.id, reasoning: true, thinkingLevelMap: { max: "max" }, compat: { forceAdaptiveThinking: true } },
      { id: "unknown", name: "unknown" },
    ]));
    await click("Add model");
    fireEvent.change(await ui.findByLabelText("Model ID"), { target: { value: sol.id } });
    fireEvent.change(ui.getByLabelText("API type"), { target: { value: sol.api } });
    assert.equal((ui.getByLabelText("Upstream value for Max") as HTMLInputElement).value, "max");
    fireEvent.change(ui.getByLabelText("Upstream value for Max"), { target: { value: "custom-max" } });
    fireEvent.submit(document.querySelector("#model-form")!);
    await waitFor(async () => assert.deepEqual((await stored()).at(-1), {
      id: sol.id, api: sol.api, reasoning: true, thinkingLevelMap: { ...sol.thinkingLevelMap, max: "custom-max" },
    }));
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

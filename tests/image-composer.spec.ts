import assert from "node:assert/strict";
import test from "node:test";

test("image picker loads configured models on first open and requires an explicit API before adding an image entry", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, waitFor, fireEvent, cleanup }, React, browser, container, controls, settings, models] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/lib/backend/composition/browser"),
    import("../src/lib/backend/composition/container"), import("../src/components/ImageGenerationControls"),
    import("../src/lib/pi/settings"), import("../src/lib/pi/models"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  container.configureBrowserBackend(ports);
  const id = "gpt-image-2.5-sunburst";
  const data = { providers: { novol: { api: "openai-responses", baseUrl: "https://example.test/v1",
    models: [{ id }, { id: "gpt-image-1" }, { id: "paint", type: "image", api: "pi-image" }] } } };
  await ports.piConfiguration.writeSettings("models", JSON.stringify(data));
  await ports.piConfiguration.writeSettings("global", JSON.stringify({ enabledModels: ["novol/" + id] }));
  await settings.usePiSettings.getState().load();
  ports.piConfiguration.listImageModels = async () => ["radius/paint", "radius/" + id];
  function Picker({ task }: { task: string }) {
    const composer = controls.useImageComposer(task);
    return React.createElement("div", { "data-blocked": String(Boolean(composer.blocked)) },
      React.createElement(controls.ImageGenerationControls, { composer, disabled: false }));
  }
  try {
    const ui = render(React.createElement(Picker, { task: "local" }));
    const button = (name: string) => ui.getByRole("button", { name });
    const click = (name: string) => fireEvent.click(button(name));
    const pick = async (name: string) => fireEvent.click(await ui.findByText(name));
    click("Generate image");
    await waitFor(() => assert.ok(models.usePiModels.getState().loaded));
    assert.equal(ui.container.querySelector("datalist"), null);
    click("Image model");
    await ui.findByText("novol");
    assert.equal(ui.queryByText("radius"), null);
    assert.equal(ui.queryByText("gpt-image-1"), null);
    await pick("paint");
    assert.equal(button("Image model").textContent, "novol/paint");
    click("Ratio");
    await pick("16:9");
    click("Size");
    await pick("2K");
    assert.equal(button("Ratio").textContent, "16:9");
    assert.equal(button("Size").textContent, "2K");
    click("Image model");
    await pick(id);
    assert.equal(ui.container.firstElementChild?.getAttribute("data-blocked"), "true");
    assert.equal(button("Add as image model").hasAttribute("disabled"), true);
    assert.deepEqual(JSON.parse((await ports.piConfiguration.readSettings("models")).content), data);
    click("API type");
    await pick("openai-images");
    click("Add as image model");
    await waitFor(() => assert.ok(settings.usePiSettings.getState().dirtyRestart));
    assert.deepEqual(JSON.parse((await ports.piConfiguration.readSettings("models")).content).providers.novol.models,
      [...data.providers.novol.models, { type: "image", id, api: "openai-images", input: ["text", "image"], output: ["image"] }]);
    // The isolated helper reads the new entry for every request, before chat restarts.
    await waitFor(() => assert.equal(ui.container.firstElementChild?.getAttribute("data-blocked"), "false"));
    settings.usePiSettings.setState({ dirtyRestart: false });
    await waitFor(() => assert.equal(ui.container.firstElementChild?.getAttribute("data-blocked"), "false"));
    ui.rerender(React.createElement(Picker, { task: "other" }));
    assert.equal(button("Generate image").getAttribute("aria-pressed"), "false");
    click("Generate image");
    assert.equal(button("Image model").textContent, "Image model");
    assert.equal(button("Ratio").textContent, "Ratio");
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

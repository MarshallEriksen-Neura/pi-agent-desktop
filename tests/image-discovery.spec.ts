import assert from "node:assert/strict";
import test from "node:test";
import { imageCandidate, imageModelOptions, recommendImageApi, type ImageCatalog } from "../src/lib/pi/image-generation";

const native: ImageCatalog = {
  models: [{ provider: "pictures", id: "new/paint", api: "pi-new-image", generate: true, input: true, edit: false }],
  protocols: [{ id: "custom-art", label: "Art", path: "art", resultPath: "pixels", body: { text: "$prompt" } }],
  issues: [],
};

test("native image-only registries, provider-specific routing and output metadata are independent of chat", () => {
  const [model] = imageModelOptions({}, [], [], native);
  assert.equal(model.ref, "pictures/new/paint");
  assert.equal(model.canEdit, false);
  assert.equal(model.acceptsImages, true);
  assert.equal(recommendImageApi("pictures", "new/paint", undefined, native), "pi-new-image");
  assert.equal(recommendImageApi("openrouter", "google/gemini-3-pro-image", undefined, native), "openrouter-chat-images");
  assert.equal(recommendImageApi("google", "gemini-3-pro-image", undefined, native), "google-generative-ai-image");
  assert.equal(recommendImageApi("novol", "gpt-image-2.6-sunburst", { api: "openai-responses" }, native), "openai-images");
  assert.equal(recommendImageApi("unknown", "vision", {}, native), undefined);
  assert.equal(imageCandidate({ ...native.models[0], id: "gpt-image-2", known: true, generate: false }), false);
});

test("fetch review offers image and edit-only entries, accepts manual protocol override and preserves chat", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, waitFor, fireEvent, cleanup }, React, browser, container, page] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/lib/backend/composition/browser"),
    import("../src/lib/backend/composition/container"), import("../src/app/models/page"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  const source = { provider: "my-proxy", input: true, generate: false, edit: false, api: "", known: true };
  ports.piConfiguration.imageCatalog = async (action, binding) => {
    assert.equal(binding?.kind, "local");
    if (action.operation === "catalog") return native;
    assert.deepEqual(action, { operation: "discover", provider: "my-proxy" });
    return { ...native, models: [
      { ...source, id: "gpt-5-mini" },
      { ...source, id: "brand-new", generate: true, api: "openai-images" },
      { ...source, id: "edit-only", edit: true, api: "openai-images" },
    ] };
  };
  container.configureBrowserBackend(ports);
  try {
    const ui = render(React.createElement(page.default));
    fireEvent.click(await ui.findByRole("button", { name: "Fetch model list" }));
    const first = await ui.findByRole("switch", { name: "Add brand-new as an image model" });
    assert.equal(first.getAttribute("aria-checked"), "false");
    assert.equal(ui.queryByRole("switch", { name: "Add gpt-5-mini as an image model" }), null);
    fireEvent.click(first);
    const picker = ui.getByRole("button", { name: "API type" });
    assert.match(picker.title, /openai-images/);
    fireEvent.click(picker);
    fireEvent.click(await ui.findByText("custom-art"));
    fireEvent.click(ui.getByRole("switch", { name: "Add edit-only as an image model" }));
    fireEvent.click(ui.getByRole("button", { name: "Add 2 · remove 0" }));
    await waitFor(async () => {
      const saved = JSON.parse((await ports.piConfiguration.readSettings("models")).content).providers["my-proxy"].models;
      assert.deepEqual(saved.map((m: { id: string }) => m.id), ["gpt-5-mini", "brand-new", "edit-only"]);
      assert.deepEqual(saved[1], { id: "brand-new", api: "custom-art", type: "image", input: ["text"], output: ["image"] });
      assert.deepEqual(saved[2], { id: "edit-only", api: "openai-images", type: "image", input: ["image"], output: ["image"] });
    });
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise(resolve => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

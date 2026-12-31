import assert from "node:assert/strict";
import test from "node:test";
import { buildImageGenerationPrompt, imageModelOptions, normalizeImageGenerationOptions } from "../src/lib/pi/image-generation";

test("image menu intersects the catalog with current models and separates setup from registered images", () => {
  const providers = {
    novol: { models: [
      { id: "gpt-image-2.5-sunburst" }, { id: "gpt-image-1" }, { id: "vision", input: ["image" as const] },
      { id: "art", type: "image" as const }, { id: "gpt-image-3", type: "classifier" as const },
    ] },
    proxy: { models: [{ id: "gpt-image-2.5-sunburst" }] },
    openrouter: { imageModelOverrides: { "vendor/art": {} } },
  };
  const runtime = [{ provider: "openrouter", id: "vendor/art" }, { provider: "openrouter", id: "google/painter" }];
  const catalog = ["radius/gpt-image-1", "openrouter/vendor/art", "openrouter/google/painter", "openrouter/other"];
  const options = imageModelOptions(providers, runtime, catalog, ["novol/gpt-image-2.5-sunburst", "openrouter/google/painter"]);
  assert.deepEqual(options.map((m) => [m.ref, m.needsSetup]), [
    ["novol/gpt-image-2.5-sunburst", true], ["novol/art", false],
    ["openrouter/vendor/art", false], ["openrouter/google/painter", false],
  ]);
  assert.deepEqual(imageModelOptions(providers, [], [], ["gpt-image-1"]).filter((m) => m.needsSetup).map((m) => m.id), ["gpt-image-1"]);
  assert.equal(imageModelOptions(providers, [], [], []).some((m) => m.id === "vision" || m.id === "gpt-image-3"), false);
  assert.deepEqual(imageModelOptions({}, [], catalog), []);
});

test("image generation options match Pi codemode contract", () => {
  assert.deepEqual(normalizeImageGenerationOptions({ model: "  openrouter/paint ", aspectRatio: " 16:9 ", size: " 2K " }), {
    model: "openrouter/paint",
    aspectRatio: "16:9",
    size: "2K",
  });
  const prompt = buildImageGenerationPrompt("a red fox", { aspectRatio: "16:9", size: "2K" }, [
    { type: "image", data: "abc", mimeType: "image/png" },
  ]);
  assert.match(prompt, /models\.generateImages/);
  assert.match(buildImageGenerationPrompt("a red fox", { model: "openrouter/paint" }), /getModelOfType/);
  assert.match(prompt, /aspectRatio/);
  assert.match(prompt, /"timeout_ms":300000/);
  assert.match(prompt, /Attached reference images: 1/);
});
import { cliCompatibility } from "../src/lib/pi/compatibility";

test("warn on unreviewed CLI versions", () => {
  assert.equal(cliCompatibility("1.0.0"), "cliUpdate.legacy");
  assert.equal(cliCompatibility("v1.12.0"), "cliUpdate.baseline");
  assert.equal(cliCompatibility("1.12.1"), "cliUpdate.review");
  assert.equal(cliCompatibility("2.0.0"), "cliUpdate.review");
  assert.equal(cliCompatibility("dev"), "cliUpdate.unknown");
});

test("create an image model and preview and save a tool image", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, waitFor, fireEvent, cleanup }, React, browser, container, page, bubble] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/lib/backend/composition/browser"),
    import("../src/lib/backend/composition/container"), import("../src/app/models/page"), import("../src/components/MessageBubble"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  let saved = "";
  ports.piConfiguration.saveToolImage = async (src) => { saved = src; };
  container.configureBrowserBackend(ports);
  try {
    const ui = render(React.createElement(page.default));
    fireEvent.click(await ui.findByRole("button", { name: "Add model" }));
    const form = document.querySelector("#model-form")!;
    fireEvent.change(form.querySelector("select")!, { target: { value: "image" } });
    const imageApi = form.querySelector('input[list="image-api-options"]')!;
    assert.equal((imageApi as HTMLInputElement).value, "");
    fireEvent.change(imageApi, { target: { value: "openai-images" } });
    fireEvent.change(form.querySelector('input[placeholder="gpt-4o"]')!, { target: { value: "test-art" } });
    fireEvent.submit(form);
    await waitFor(async () => {
      const file = await ports.piConfiguration.readSettings("models");
      const models = JSON.parse(file.content).providers["my-proxy"].models;
      assert.deepEqual(models.find((m: { id: string }) => m.id === "test-art"), {
        id: "test-art", type: "image", api: "openai-images", input: ["text", "image"], output: ["image"],
      });
    });
    ui.unmount();
    const { usePiModels } = await import("../src/lib/pi/models");
    const provider = "my-proxy";
    const config = { baseUrl: "https://example.test", api: "openai-completions" };
    const models = () => usePiModels.getState().data.providers[provider].models!.filter((m) => m.id === "test-art");
    await usePiModels.getState().addModel(provider, config, { id: "test-art", name: "chat" });
    assert.deepEqual(models().map((m) => m.type ?? "chat"), ["image", "chat"]);
    await usePiModels.getState().updateModel(provider, "test-art", provider, config,
      { id: "test-art", name: "new picture", type: "image", api: "openrouter-images" });
    assert.deepEqual(models().map((m) => m.name), ["chat", "new picture"]);
    await usePiModels.getState().removeModel(provider, "test-art", "image");
    assert.deepEqual(models(), [{ id: "test-art", name: "chat" }]);
    const src = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const result = render(React.createElement(bubble.MessageBubble, { m: {
      id: "result", role: "assistant", text: "", thinking: "", streaming: false,
      tools: [{ id: "a", name: "codemode", status: "done", images: [src] }],
    } }));
    fireEvent.click(result.getByRole("button", { name: "View image" }));
    assert.equal(result.container.querySelectorAll("img").length, 2);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(result.getByRole("button", { name: "Save image" }));
    assert.equal(saved, src);
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

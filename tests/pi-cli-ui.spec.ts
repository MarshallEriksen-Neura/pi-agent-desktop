import assert from "node:assert/strict";
import test from "node:test";
import { IMAGE_APIS, imageModelOptions } from "../src/lib/pi/image-generation";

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
  const options = imageModelOptions(providers, runtime, catalog);
  assert.deepEqual(options.map((m) => [m.ref, m.needsSetup]), [
    ["novol/gpt-image-2.5-sunburst", true], ["novol/gpt-image-1", true], ["novol/art", false],
    ["proxy/gpt-image-2.5-sunburst", true],
    ["openrouter/vendor/art", false], ["openrouter/google/painter", false],
  ]);
  assert.equal(imageModelOptions(providers, [], []).some((m) => m.id === "vision" || m.id === "gpt-image-3"), false);
  assert.deepEqual(imageModelOptions({}, [], catalog), []);
});

test("Gemini image models remain visible when the chat runtime exposes no enabled models", () => {
  const id = "google/gemini-3-pro-image";
  const providers = {
    openrouter: { models: [{ id }, { id: "google/gemini-nano-banana-3" }] },
    google: { models: [{ id: "gemini-2.5-flash-image" }, { id: "gemini-2.5-flash" }] },
  };
  const options = imageModelOptions(providers, [], ["openrouter/" + id]);
  assert.deepEqual(options.map((m) => [m.ref, m.needsSetup]), [
    ["openrouter/" + id, false], ["openrouter/google/gemini-nano-banana-3", true],
    ["google/gemini-2.5-flash-image", true],
  ]);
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
    fireEvent.click(ui.getByRole("button", { name: "Image generation" }));
    assert.equal(form.querySelector("select, datalist"), null);
    fireEvent.change(ui.getByLabelText("Model ID"), { target: { value: "test-art" } });
    const confirm = ui.getByRole("button", { name: "Add" }) as HTMLButtonElement;
    assert.equal(confirm.disabled, true);
    const picker = ui.getByRole("button", { name: "API type" });
    fireEvent.click(picker);
    for (const api of IMAGE_APIS) await ui.findByText(api);
    fireEvent.click(ui.getByText("openai-images"));
    assert.match(picker.title, /images\/generations/);
    assert.equal(confirm.disabled, false);
    assert.equal(ui.getByRole("switch", { name: "Accepts reference images" }).getAttribute("aria-checked"), "true");
    assert.equal(ui.getByRole("switch", { name: "Also returns text" }).getAttribute("aria-checked"), "false");
    fireEvent.click(confirm);
    await waitFor(async () => {
      const file = await ports.piConfiguration.readSettings("models");
      const models = JSON.parse(file.content).providers["my-proxy"].models;
      assert.deepEqual(models.find((m: { id: string }) => m.id === "test-art"), {
        id: "test-art", type: "image", api: "openai-images", input: ["text", "image"], output: ["image"],
      });
    });
    fireEvent.click(await ui.findByTitle("test-art"));
    const edited = await ui.findByRole("button", { name: "API type" });
    assert.match(edited.title, /openai-images/);
    fireEvent.click(edited);
    fireEvent.click(await ui.findByText("google-generative-ai-image"));
    fireEvent.click(ui.getByRole("switch", { name: "Also returns text" }));
    fireEvent.click(ui.getByRole("switch", { name: "Accepts reference images" }));
    fireEvent.click(ui.getByRole("button", { name: "Save changes" }));
    await waitFor(async () => {
      const file = await ports.piConfiguration.readSettings("models");
      const models = JSON.parse(file.content).providers["my-proxy"].models;
      assert.deepEqual(models.find((m: { id: string }) => m.id === "test-art"), {
        id: "test-art", type: "image", api: "google-generative-ai-image", input: ["text"], output: ["text", "image"],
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

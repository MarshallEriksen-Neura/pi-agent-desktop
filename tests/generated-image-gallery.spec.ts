import assert from "node:assert/strict";
import test from "node:test";

test("generated images switch and save from the gallery and full-screen preview", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, waitFor, fireEvent, within, cleanup }, React, browser, container, bubble] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/lib/backend/composition/browser"),
    import("../src/lib/backend/composition/container"), import("../src/components/MessageBubble"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  let saved = "";
  ports.piConfiguration.saveToolImage = async (src) => {
    if (src.startsWith("data:image/png")) throw new Error("write failed");
    saved = src;
  };
  container.configureBrowserBackend(ports);
  try {
    const src = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const drawing = {
      id: "drawing", role: "assistant" as const, text: "", thinking: "",
      imageGeneration: { provider: "test", model: "test-art" },
    };
    const tool = { id: "drawing-tool", name: "Generate image" };
    const gallery = render(React.createElement(bubble.MessageBubble, { m: {
      ...drawing, streaming: true, tools: [{ ...tool, status: "running" }],
    } }));
    assert.match(gallery.getByRole("status").textContent!, /Generating image…test-art/);
    assert.equal(gallery.container.querySelectorAll(".ai-elements-tool").length, 0);

    const second = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    gallery.rerender(React.createElement(bubble.MessageBubble, { m: {
      ...drawing, streaming: false,
      tools: [{ ...tool, status: "done", images: [src, second], omittedImages: true }],
    } }));
    assert.ok(gallery.getByText(/Some images could not be shown/));
    assert.equal(gallery.queryAllByText("Save image").length, 0);
    fireEvent.click(gallery.getByRole("button", { name: "Image 2 of 2" }));
    fireEvent.click(gallery.getByRole("button", { name: "View image" }));
    const dialog = gallery.getByRole("dialog");
    assert.equal(dialog.querySelector("img")?.src, second);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save image" }));
    assert.equal(saved, second);
    await waitFor(() => assert.equal(dialog.querySelectorAll("button:disabled").length, 0));
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    assert.equal(dialog.querySelector("img")?.src, src);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save image" }));
    assert.match((await within(dialog).findByRole("alert")).textContent!, /Could not save this image/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Previous image" }));
    assert.equal(within(dialog).queryAllByRole("alert").length, 0);
    fireEvent.keyDown(document, { key: "Escape" });
    assert.equal(gallery.queryAllByRole("dialog").length, 0);
    assert.equal(gallery.getByRole("button", { name: "Image 2 of 2" }).getAttribute("aria-pressed"), "true");
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

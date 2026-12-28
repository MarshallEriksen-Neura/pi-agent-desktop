import assert from "node:assert/strict";
import test from "node:test";

test("model editors display runtime limits without copying them into models.json", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, waitFor, fireEvent, cleanup }, React, browser, container, page, { usePi }, { NumberRow }] = await Promise.all([
    import("@testing-library/react"), import("react"), import("../src/lib/backend/composition/browser"),
    import("../src/lib/backend/composition/container"), import("../src/app/models/page"), import("../src/lib/pi/store"),
    import("../src/components/settings-ui"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  container.configureBrowserBackend(ports);
  const config = ports.piConfiguration;
  const stored = async () => JSON.parse((await config.readSettings("models")).content).providers.proxy;
  try {
    await config.writeSettings("models", JSON.stringify({ providers: { proxy: {
      api: "openai-completions", baseUrl: "https://example.test", models: [{ id: "custom" }],
    } } }), null);
    usePi.setState({ models: [
      { provider: "proxy", id: "custom", contextWindow: 128000, maxTokens: 16384 },
      { provider: "proxy", id: "builtin", contextWindow: 256000, maxTokens: 8192 },
    ] });
    const ui = render(React.createElement(page.default));
    fireEvent.click(await ui.findByTitle("custom"));
    assert.equal((ui.getByLabelText("Context window") as HTMLInputElement).value, "");
    assert.match(ui.container.textContent ?? document.body.textContent ?? "", /128000.*16384/);
    fireEvent.change(ui.getByLabelText("Display name"), { target: { value: "Renamed" } });
    fireEvent.submit(document.querySelector("#model-form")!);
    await waitFor(async () => assert.deepEqual((await stored()).models, [{ id: "custom", name: "Renamed" }]));

    const edit = () => fireEvent.click(ui.getByRole("button", { name: "Edit model capabilities for builtin" }));
    const save = () => ui.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    edit();
    const context = await ui.findByLabelText("Context window");
    fireEvent.change(context, { target: { value: "0" } });
    assert.equal(save().disabled, true);
    fireEvent.change(context, { target: { value: "400000" } });
    fireEvent.change(ui.getByLabelText("Max output tokens"), { target: { value: "32768" } });
    fireEvent.click(save());
    await waitFor(async () => assert.deepEqual((await stored()).modelOverrides, {
      builtin: { contextWindow: 400000, maxTokens: 32768 },
    }));
    edit();
    for (const label of ["Context window", "Max output tokens"]) {
      fireEvent.change(await ui.findByLabelText(label), { target: { value: "" } });
    }
    fireEvent.click(save());
    await waitFor(async () => assert.equal((await stored()).modelOverrides, undefined));
    ui.unmount();

    const writes: (number | undefined)[] = [];
    const row = render(React.createElement(NumberRow, {
      label: "Reserve tokens", value: 16384, integer: true, min: 0, onCommit: (n) => writes.push(n),
    }));
    const input = row.getByRole("textbox");
    for (const value of ["0.5", "9007199254740992", "-1", "0", ""]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    }
    assert.deepEqual(writes, [0, undefined]);
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

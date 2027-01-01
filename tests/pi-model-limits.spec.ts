import assert from "node:assert/strict";
import test from "node:test";

test("model editors keep runtime limits implicit and round-trip automatic and manual image input", async () => {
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
      modelOverrides: { custom: { input: ["text", "image"] } },
    } } }), null);
    usePi.setState({ models: [
      { provider: "proxy", id: "custom", contextWindow: 128000, maxTokens: 16384 },
      { provider: "proxy", id: "builtin", contextWindow: 256000, maxTokens: 8192 },
    ] });
    const ui = render(React.createElement(page.default));
    fireEvent.click(await ui.findByTitle("custom"));
    const imageMode = (name: string) => ui.getByRole("button", { name });
    assert.equal(imageMode("Auto").getAttribute("aria-pressed"), "true");
    assert.ok(ui.getByText(/The image input override \(Force on\) takes precedence/));
    assert.equal((ui.getByLabelText("Context window") as HTMLInputElement).value, "");
    assert.match(ui.container.textContent ?? document.body.textContent ?? "", /128000.*16384/);
    fireEvent.change(ui.getByLabelText("Display name"), { target: { value: "Renamed" } });
    fireEvent.submit(document.querySelector("#model-form")!);
    await waitFor(async () => assert.deepEqual((await stored()).models, [{ id: "custom", name: "Renamed" }]));
    assert.deepEqual((await stored()).modelOverrides, { custom: { input: ["text", "image"] } });

    const save = () => ui.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    fireEvent.click(ui.getByRole("button", { name: "Edit model capabilities for Renamed" }));
    assert.equal(imageMode("Force on").getAttribute("aria-pressed"), "true");
    fireEvent.click(imageMode("Auto"));
    fireEvent.click(save());
    await waitFor(async () => assert.equal((await stored()).modelOverrides, undefined));

    for (const [previous, mode, input] of [
      ["Auto", "Force off", ["text"]],
      ["Force off", "Force on", ["text", "image"]],
      ["Force on", "Auto", undefined],
    ] as const) {
      fireEvent.click(await ui.findByTitle("custom"));
      assert.equal(imageMode(previous).getAttribute("aria-pressed"), "true");
      fireEvent.click(imageMode(mode));
      fireEvent.submit(document.querySelector("#model-form")!);
      await waitFor(async () => assert.deepEqual((await stored()).models, [
        { id: "custom", name: "Renamed", ...(input ? { input } : {}) },
      ]));
    }

    const edit = () => fireEvent.click(ui.getByRole("button", { name: "Edit model capabilities for builtin" }));
    edit();
    assert.equal(imageMode("Auto").getAttribute("aria-pressed"), "true");
    fireEvent.click(imageMode("Force off"));
    const context = await ui.findByLabelText("Context window");
    fireEvent.change(context, { target: { value: "0" } });
    assert.equal(save().disabled, true);
    fireEvent.change(context, { target: { value: "400000" } });
    fireEvent.change(ui.getByLabelText("Max output tokens"), { target: { value: "32768" } });
    fireEvent.click(save());
    await waitFor(async () => assert.deepEqual((await stored()).modelOverrides, {
      builtin: { contextWindow: 400000, maxTokens: 32768, input: ["text"] },
    }));
    edit();
    assert.equal(imageMode("Force off").getAttribute("aria-pressed"), "true");
    fireEvent.click(imageMode("Force on"));
    fireEvent.click(save());
    await waitFor(async () => assert.deepEqual((await stored()).modelOverrides, {
      builtin: { contextWindow: 400000, maxTokens: 32768, input: ["text", "image"] },
    }));
    edit();
    assert.equal(imageMode("Force on").getAttribute("aria-pressed"), "true");
    fireEvent.click(imageMode("Auto"));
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

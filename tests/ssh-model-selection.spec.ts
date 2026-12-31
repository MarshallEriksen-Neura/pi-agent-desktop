import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteModelSnapshot } from "../src/lib/backend/ports/model-configuration";

test("SSH model page and picker share one snapshot and show selections before the server replies", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
  const React = await import("react");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  const container = await import("../src/lib/backend/composition/container");
  const { useSessions } = await import("../src/lib/pi/sessions");
  const { usePi } = await import("../src/lib/pi/store");
  const { usePiModels } = await import("../src/lib/pi/models");
  const { default: ModelsPage } = await import("../src/app/models/page");
  const { ModelPicker } = await import("../src/components/ModelPicker");
  const { t } = await import("../src/lib/i18n");
  const binding = { kind: "ssh", profileId: "work", profileRevision: 1, hostAlias: "host",
    remoteCwd: "/repo", launcherProtocolVersion: 1 } as const;
  const models = Array.from({ length: 200 }, (_, i) => ({ id: "model-" + i, name: "Model " + i }));
  const snapshot: RemoteModelSnapshot = {
    scope: "global", stateToken: "first", enabledModels: { global: ["p/model-0"], project: null },
    data: { providers: { p: { remoteManaged: true, models } } },
  };
  const ports = createBrowserBackendPorts();
  let reads = 0;
  let writes = 0;
  let finish!: () => void;
  const saving = new Promise<void>((resolve) => { finish = resolve; });
  ports.createModelConfiguration = () => ({ kind: "ssh", port: {
    read: async () => { reads++; return snapshot; },
    setEnabled: async (_scope, token, selection) => {
      writes++;
      assert.equal(token, "first");
      assert.deepEqual(selection, ["p/model-0", "p/model-1"]);
      await saving;
      throw new Error("configurationChanged");
    },
    mutate: async () => { throw new Error("unexpected edit"); },
    fetchModels: async () => [],
  } });
  container.configureBrowserBackend(ports);
  useSessions.setState({ executionBinding: binding });
  usePi.setState({ status: "ready", models: models.map(m => ({ ...m, provider: "p" })) });
  try {
    const picker = render(React.createElement(ModelPicker));
    await waitFor(() => assert.ok(usePiModels.getState().loaded));
    const page = render(React.createElement(ModelsPage));
    const row = () => page.container.querySelector('button[aria-label="Model 1"]')!;
    await waitFor(() => assert.equal(row()?.getAttribute("aria-pressed"), "false"));
    assert.equal(reads, 1);
    fireEvent.click(row());
    assert.equal(row().getAttribute("aria-pressed"), "true");
    await waitFor(() => assert.equal(writes, 1));
    page.unmount();
    fireEvent.click(picker.getByRole("button", { name: t("modelPicker.select") }));
    await picker.findByText("Model 1");
    assert.equal(picker.queryByText("Model 2"), null);
    assert.equal(reads, 1);
    await act(async () => { finish(); await saving; });
    await waitFor(() => assert.equal(picker.queryByText("Model 1"), null));
    assert.ok(picker.getByText("Model 0"));
    assert.match(usePiModels.getState().lastError ?? "", /configurationChanged/);
  } finally {
    finish();
    cleanup();
    container.resetBackendContainerForTests();
    await GlobalRegistrator.unregister();
  }
});

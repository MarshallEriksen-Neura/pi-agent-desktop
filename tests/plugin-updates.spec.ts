import assert from "node:assert/strict";
import test from "node:test";
import type { PiManagementMutationResult, PackageMutationRequest } from "../src/lib/backend/ports/pi-management";

test("plugin updates survive page navigation and keep results isolated by target", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const [{ render, fireEvent, cleanup, act, waitFor }, React, browser, container, page, sessions, settings, pi] =
    await Promise.all([
      import("@testing-library/react"), import("react"),
      import("../src/lib/backend/composition/browser"), import("../src/lib/backend/composition/container"),
      import("../src/app/plugins/page"), import("../src/lib/pi/sessions"),
      import("../src/lib/pi/settings"), import("../src/lib/pi/store"),
    ]);

  const ports = browser.createBrowserBackendPorts();
  const factory = ports.createPiManagement;
  const calls: PackageMutationRequest[] = [];
  let complete!: (result: PiManagementMutationResult) => void;
  let reject!: (error: Error) => void;
  ports.createPiManagement = (binding, root) => {
    const port = factory(binding, root);
    return {
      ...port,
      inspect: async () => {
        const snapshot = await port.inspect();
        snapshot.globalSettings.content = JSON.stringify({ packages: ["npm:pi-skills"] });
        snapshot.packageLocks.global = JSON.stringify({ dependencies: { "pi-skills": { version: "1.0.0" } } });
        return snapshot;
      },
      mutatePackage: (request) => {
        calls.push(request);
        return new Promise((resolve, fail) => {
          complete = resolve;
          reject = fail;
        });
      },
    };
  };
  container.configureBrowserBackend(ports);
  settings.usePiSettings.setState({ mock: true });
  pi.usePi.setState({ refresh: async () => {} });
  const mount = () => render(React.createElement(page.default));
  try {
    let view = mount();
    const button = (name: string) => view.getByRole("button", { name }) as HTMLButtonElement;
    await view.findByText("Updates available (1)");
    fireEvent.change(view.getByRole("searchbox"), { target: { value: "skills" } });
    fireEvent.click(button("Update"));
    assert.ok(view.getByRole("progressbar", { name: "Updating pi-skills" }));
    view.unmount();
    view = mount();
    assert.ok(view.getByRole("progressbar", { name: "Updating pi-skills" }));
    assert.equal((view.getByRole("searchbox") as HTMLInputElement).value, "skills");
    assert.equal(button("Update all").disabled, true);
    fireEvent.click(button("Update all"));
    assert.deepEqual(calls, [{ operation: "update", source: "npm:pi-skills", expectedState: "mock-1" }]);
    const snapshot = await ports.createPiManagement().inspect();
    snapshot.stateToken = "after-update";
    snapshot.packageLocks.global = JSON.stringify({ dependencies: { "pi-skills": { version: "1.4.0" } } });
    await act(async () => complete({ code: 0, stdout: "", stderr: "", snapshot }));
    assert.ok(!view.queryByRole("progressbar"));
    assert.ok(view.getByText("Up to date"));
    fireEvent.click(view.getByLabelText("Discover"));
    view.unmount();
    view = mount();
    assert.ok(view.getByText("Install to"));
    fireEvent.click(view.getByLabelText("Installed"));
    view.unmount();
    view = mount();
    assert.ok(view.getByText(/Updated npm:pi-skills.*1.0.0 → 1.4.0/));
    fireEvent.click(button("Close"));
    await waitFor(() => assert.ok(!view.queryByText(/Updated npm:/)));

    fireEvent.click(button("Update all"));
    assert.ok(view.getByRole("progressbar", { name: "Updating all plugins" }));
    assert.deepEqual(calls[1], { operation: "updateAll", expectedState: "after-update" });
    view.unmount();
    await act(async () => reject(new Error("offline")));
    view = mount();
    assert.match(view.getByRole("alert").textContent ?? "", /offline/);
    assert.equal(button("Update all").disabled, false);

    view.unmount();
    const local = sessions.useSessions.getState().executionBinding;
    sessions.useSessions.setState({ executionBinding: {
      kind: "ssh", profileId: "host-a", profileRevision: 1, hostAlias: "host-a",
      remoteCwd: "/project", launcherProtocolVersion: 1,
    } });
    settings.usePiSettings.setState({ dirtyRestart: false });
    view = mount();
    await view.findByText("Update all");
    assert.ok(!view.queryByRole("alert"));
    assert.equal((view.getByRole("searchbox") as HTMLInputElement).value, "");
    fireEvent.click(button("Update all"));
    const hostA = sessions.useSessions.getState().executionBinding;
    assert.ok(hostA.kind === "ssh");
    const remoteSnapshot = await ports.createPiManagement(hostA).inspect();
    view.unmount();
    sessions.useSessions.setState({ executionBinding: { ...hostA, profileId: "host-b" } });
    view = mount();
    await view.findByText("Update all");
    assert.equal(button("Update all").disabled, false);
    await act(async () => complete({ code: 1, stdout: "", stderr: "remote failed", snapshot: remoteSnapshot }));
    assert.ok(!view.queryByRole("alert"));
    assert.ok(!view.queryByRole("progressbar"));
    view.unmount();
    sessions.useSessions.setState({ executionBinding: hostA });
    view = mount();
    await waitFor(() => assert.match(view.getByRole("alert").textContent ?? "", /remote failed/));
    assert.equal(button("Update all").disabled, false);
    view.unmount();
    sessions.useSessions.setState({ executionBinding: local });
    view = mount();
    await view.findByText("Update all");
    assert.match(view.getByRole("alert").textContent ?? "", /offline/);
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await GlobalRegistrator.unregister();
  }
});

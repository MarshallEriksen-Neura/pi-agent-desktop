import assert from "node:assert/strict";
import test from "node:test";

test("the explorer requires explicit confirmation and dismisses stale delete dialogs", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { act, render, fireEvent, cleanup, waitFor, within } = await import("@testing-library/react");
  const React = await import("react");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  const { createDesktopRemoteWorkspaceFsPort } = await import("../src/lib/backend/desktop/remote-workspace-fs");
  const ports = createBrowserBackendPorts();
  const calls: string[] = [];
  const file = { name: "draft.txt", path: "/repo/draft.txt", isDir: false };
  const dir = { name: "docs", path: "/repo/docs", isDir: true };
  ports.workspaceFs.deleteEntry = async (path) => { calls.push(path); };
  ports.workspaceFs.listDir = async () => [];
  ports.createWorkspaceFs = (target) => target === "ssh:test"
    ? createDesktopRemoteWorkspaceFsPort(target, {
        async invoke<T>(_command: string, args?: Record<string, unknown>) {
          const { operation, path } = args!;
          calls.push(String(operation));
          if (operation === "read") return { ok: true, operation, path, content: "draft", hash: "v1" } as T;
          if (operation === "list") return { ok: true, operation, path, entries: [dir] } as T;
          assert.equal(args?.expectedHash, "v1");
          return { ok: true, operation, path, kind: "file" } as T;
        },
      })
    : ports.workspaceFs;
  container.configureBrowserBackend(ports);
  const { useWorkspace } = await import("../src/lib/workspace");
  const { Sidebar } = await import("../src/components/Sidebar");
  const { useUI } = await import("../src/lib/store");
  useWorkspace.setState({
    initialized: true, root: "/repo", targetId: "ssh:test", entries: { "/repo": [file, dir] },
  });
  try {
    const ui = render(React.createElement(Sidebar));
    const prompt = async (name: string) => {
      fireEvent.contextMenu(ui.getByText(name));
      fireEvent.click(ui.getByRole("menuitem", { name: "Delete" }));
      const dialog = ui.getByRole("alertdialog");
      assert.ok(dialog.textContent?.includes("/repo/" + name));
      await waitFor(() => assert.ok(!ui.queryByRole("menu")));
      return within(dialog);
    };
    const cancel = await prompt(file.name);
    assert.deepEqual(calls, []);
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.click(cancel.getByRole("button", { name: "Cancel" }));
    assert.ok(!ui.queryByRole("alertdialog"));
    await prompt(dir.name);
    assert.ok(ui.getByText(/Only empty remote folders/));
    fireEvent.keyDown(document, { key: "Escape" });
    assert.ok(!ui.queryByRole("alertdialog"));
    assert.deepEqual(calls, []);

    const confirm = await prompt(file.name);
    fireEvent.click(confirm.getByRole("button", { name: "Delete" }));
    await waitFor(() => assert.ok(!ui.queryByRole("alertdialog")));
    assert.deepEqual(calls, ["read", "delete", "list"]);
    assert.ok(!ui.queryByText(file.name));
    await prompt(dir.name);
    act(() => useWorkspace.getState().retarget("local"));
    assert.ok(!ui.queryByRole("alertdialog"));
    assert.equal(calls.length, 3);

    act(() => {
      useWorkspace.setState({ root: "/repo", entries: { "/repo": [dir] }, docs: { "/repo/docs/a": "a" } });
      useUI.getState().setActiveFile("/repo/docs/a");
    });
    const folder = await prompt(dir.name);
    assert.ok(ui.getByText(/all its contents/));
    assert.equal(calls.length, 3);
    fireEvent.click(folder.getByRole("button", { name: "Delete" }));
    await waitFor(() => assert.ok(!ui.queryByRole("alertdialog")));
    assert.deepEqual(calls, ["read", "delete", "list", dir.path]);
    assert.equal(useUI.getState().activeFile, "");
    assert.deepEqual(useWorkspace.getState().docs, {});
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await GlobalRegistrator.unregister();
  }
});

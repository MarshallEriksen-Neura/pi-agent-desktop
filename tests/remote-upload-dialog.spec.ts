import assert from "node:assert/strict";
import test from "node:test";
import type { RemoteUploadRequest } from "../src/lib/backend/ports/remote-profiles";
import type { FileDropEvent } from "../src/lib/backend/ports/file-drop";

test("SSH uploads pin the selected host and directory, retain partial results and allow retries", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  Reflect.deleteProperty(Element.prototype, "animate");
  const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
  const React = await import("react");
  const container = await import("../src/lib/backend/composition/container");
  const { createBrowserBackendPorts } = await import("../src/lib/backend/composition/browser");
  const ports = createBrowserBackendPorts();
  container.configureBrowserBackend(ports);
  const { RemoteAgentSettings } = await import("../src/components/RemoteAgentSettings");
  const { ExecutionTargetPicker } = await import("../src/components/ExecutionTargetPicker");
  const { RemoteFileDrop } = await import("../src/components/RemoteFileDrop");
  const { useSessions } = await import("../src/lib/pi/sessions");
  const { useWorkspace } = await import("../src/lib/workspace");
  const requests: RemoteUploadRequest[] = [];
  const refreshed: string[] = [];
  const profile = {
    id: "a", name: "Build machine", sshHost: "build", revision: 7, launcherProtocolVersion: 1,
    launcherPath: "/bin/launcher", lifecycle: "attached" as const,
  };
  ports.remoteProfiles.list = async () => [profile];
  ports.projectCatalog.browse = async (target, path = "/home") => {
    assert.equal(target, "ssh:a");
    return { path, entries: path === "/project" ? [{ name: "data", path: "/project/data", isDir: true }] : [] };
  };
  ports.remoteProfiles.uploadFiles = async (request, progress, signal) => {
    requests.push(request);
    if (requests.length > 1) return [{ name: "file.bin", errorCode: "workspaceExists" }];
    progress({ stage: "sending", index: 2, total: 2, percent: 72, name: "file.bin" });
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return [{ name: "first.bin", errorCode: null }, { name: "file.bin", errorCode: "uploadCancelled" }];
  };
  useSessions.setState({ executionBinding: {
    kind: "ssh", profileId: profile.id, profileRevision: 7, hostAlias: "build",
    remoteCwd: "/project", expectedServerId: "server-a", launcherProtocolVersion: 1,
  } });
  useWorkspace.setState({ targetId: "ssh:a", refreshDir: async (dir) => { refreshed.push(dir); } });
  try {
    const settings = render(React.createElement(RemoteAgentSettings));
    fireEvent.click(await settings.findByRole("button", { name: "Upload files to build" }));
    await settings.findByDisplayValue("/home/");
    settings.unmount();

    const ui = render(React.createElement(ExecutionTargetPicker));
    const choose = async () => {
      const button = await ui.findByRole("button", { name: "Choose local files…" }) as HTMLButtonElement;
      await waitFor(() => assert.equal(button.disabled, false));
      fireEvent.click(button);
    };
    fireEvent.click(await ui.findByText(profile.name));
    fireEvent.click(await ui.findByText("Upload files to server"));
    await ui.findByDisplayValue("/project/");
    fireEvent.click(await ui.findByText("data"));
    await ui.findByDisplayValue("/project/data/");
    await choose();
    await ui.findByText(/72%/);
    assert.deepEqual([...requests], [{
      profileId: "a", profileRevision: 7, expectedServerId: "server-a",
      directory: "/project/data", dialogTitle: "Upload to build:/project/data",
    }]);
    fireEvent.click(ui.getByText("Cancel"));
    await ui.findByText(/Upload cancelled/);
    assert.ok(ui.getByText("Uploaded and verified"));
    assert.deepEqual(refreshed, ["/project/data"]);
    fireEvent.click(ui.getByText("Upload more files…"));
    await choose();
    await ui.findByText(/already in use/);
    assert.equal(requests.length, 2);
    assert.deepEqual(refreshed, ["/project/data"]);
    fireEvent.click(ui.getByText("Done"));
    assert.equal(ui.queryByRole("dialog"), null);
    ui.unmount();

    let drag!: (event: FileDropEvent) => void;
    let listeners = 0;
    ports.fileDrop.onDrag = async (handler) => {
      drag = handler;
      listeners++;
      return () => { listeners--; };
    };
    ports.remoteProfiles.uploadFiles = async (request) => {
      requests.push(request);
      return [{ name: "资料.bin", errorCode: null }];
    };
    const target = useSessions.getState().executionBinding;
    assert.equal(target.kind, "ssh");
    useWorkspace.setState({ root: "/project" });
    const windowDrop = render(React.createElement(React.StrictMode, null, React.createElement(RemoteFileDrop)));
    const paths = ["C:\\local\\资料.bin", "C:\\local\\notes.txt"];
    const position = { x: 15, y: 40 };
    const enter = () => act(async () => drag({ type: "enter", paths, position }));
    const drop = () => act(async () => drag({ type: "drop", paths, position }));
    await enter();
    assert.ok(windowDrop.getByText("build:/project"));
    await act(() => drag({ type: "leave" }));
    assert.equal(windowDrop.queryByText("build:/project"), null);
    await enter();
    useSessions.setState({ executionBinding: { ...target, profileRevision: 8 } });
    await drop();
    assert.equal(requests.length, 2);
    useSessions.setState({ executionBinding: { kind: "local", targetId: "local" } });
    await drop();
    assert.equal(requests.length, 2);
    useSessions.setState({ executionBinding: target });
    await enter();
    await drop();
    await windowDrop.findByText("Uploaded and verified");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], {
      profileId: "a", profileRevision: 7, expectedServerId: "server-a",
      directory: "/project", dialogTitle: "Upload to build:/project", droppedPaths: paths,
    });
    assert.deepEqual(refreshed, ["/project/data", "/project"]);
    assert.equal(windowDrop.queryByText("Choose local files…"), null);
    windowDrop.unmount();
    assert.equal(listeners, 0);
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await GlobalRegistrator.unregister();
  }
});

/**
 * Switching execution target must repoint the workspace.
 *
 * `switchExecutionTarget` reset sessions, the task registry and the active id,
 * but never touched the workspace store. Switching a conversation to an SSH
 * target therefore left the file tree showing the *local* project — same root,
 * same entries, same open documents — with nothing marking them as belonging to
 * another host.
 *
 * That was invisible only because `openProject`/`pickProject` early-returned
 * under SSH, so the stale tree was inert. Once remote reads exist (V2.3), one
 * store would hold entries from two hosts keyed by bare path, and
 * `docs["/src/main.rs"]` becomes ambiguous.
 *
 * Lives in the isolated entry because it drives the real workspace store.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createBrowserBackendPorts } from "../../src/lib/backend/composition/browser";
import { createDesktopRemoteWorkspaceFsPort } from "../../src/lib/backend/desktop/remote-workspace-fs";
import {
  configureBrowserBackend,
  resetBackendContainerForTests,
} from "../../src/lib/backend/composition/container";
import { useWorkspace } from "../../src/lib/workspace";
import { LOCAL_WORKSPACE_TARGET } from "../../src/lib/workspace-target";
import { useUI } from "../../src/lib/store";

function seedLocalTree(): void {
  useWorkspace.setState({
    root: "D:/project",
    targetId: LOCAL_WORKSPACE_TARGET,
    mock: false,
    entries: { "D:/project": [{ name: "main.rs", path: "D:/project/main.rs", isDir: false }] },
    expanded: { "D:/project": true },
    docs: { "D:/project/main.rs": "fn main() {}" },
    docHashes: { "D:/project/main.rs": "old-host" },
    conflicts: { "D:/project/main.rs": { currentHash: "different" } },
    loadError: null,
  });
  useUI.getState().setActiveFile("D:/project/main.rs");
}

async function withRemoteTree(
  reply: (args: Record<string, unknown>) => unknown,
  run: (ws: ReturnType<typeof useWorkspace.getState>) => Promise<void>,
) {
  const previous = useWorkspace.getState();
  const active = useUI.getState().activeFile;
  resetBackendContainerForTests();
  const ports = createBrowserBackendPorts();
  ports.createWorkspaceFs = (target) => {
    assert.equal(target, "ssh:prod-1");
    return createDesktopRemoteWorkspaceFsPort(target, {
      async invoke<T>(command: string, args?: Record<string, unknown>) {
        assert.equal(command, "remote_workspace_request");
        assert.ok(args);
        assert.equal(args.id, "prod-1");
        return (await reply(args)) as T;
      },
    });
  };
  configureBrowserBackend(ports);
  try {
    seedLocalTree();
    previous.retarget("ssh:prod-1");
    useWorkspace.setState({ root: "/repo", entries: { "/repo": [] } });
    await run(useWorkspace.getState());
  } finally {
    useWorkspace.setState(previous, true);
    useUI.getState().setActiveFile(active);
    resetBackendContainerForTests();
  }
}

test("SSH creation refreshes the tree and uses the created file's hash on first save", async () => {
  const path = "/repo/new.txt";
  const entry = { path, name: "new.txt", isDir: false };
  const calls: Record<string, unknown>[] = [];
  await withRemoteTree((args) => {
    calls.push(args);
    const { operation, path } = args;
    if (operation === "list") return { ok: true, operation, path, entries: [entry] };
    if (operation === "mkdir") return { ok: true, operation, path, created: true };
    return { ok: true, operation, path, hash: operation === "create" ? "empty" : "saved", bytes: 0 };
  }, async (ws) => {
    await ws.createFile("/repo", "new.txt");
    const state = useWorkspace.getState();
    assert.equal(state.loadError, null);
    assert.deepEqual(state.entries["/repo"], [entry]);
    assert.equal(state.docs[path], "");
    assert.equal(state.docHashes[path], "empty");
    assert.equal(useUI.getState().activeFile, path);
    await ws.saveFile(path, "hello");
    assert.equal(useWorkspace.getState().docHashes[path], "saved");
    await ws.createDir("/repo", "src");
    assert.equal(useUI.getState().activeFile, path);
    assert.deepEqual(calls, [
      { id: "prod-1", operation: "create", path },
      { id: "prod-1", operation: "list", path: "/repo" },
      { id: "prod-1", operation: "write", path, encoding: "utf8", expectedHash: "empty", body: "hello" },
      { id: "prod-1", operation: "mkdir", path: "/repo/src" },
      { id: "prod-1", operation: "list", path: "/repo" },
    ]);
  });
});

test("an occupied SSH path leaves the open document and its hash intact", async () => {
  await withRemoteTree(() => ({ ok: false, errorCode: "workspaceExists" }), async (ws) => {
    const path = "/repo/existing";
    useWorkspace.setState({ docs: { [path]: "draft" }, docHashes: { [path]: "original" } });
    await ws.createFile("/repo", "existing");
    const state = useWorkspace.getState();
    assert.match(state.loadError ?? "", /workspaceExists/);
    assert.equal(state.docs[path], "draft");
    assert.equal(state.docHashes[path], "original");
    assert.equal(useUI.getState().activeFile, "");
  });
});

test("late SSH creation cannot refresh or open a file on the next host", async () => {
  const operations: unknown[] = [];
  await withRemoteTree(({ operation, path }) => {
    operations.push(operation);
    return { ok: true, operation, path, hash: "empty", bytes: 0 };
  }, async (ws) => {
    const pending = ws.createFile("/repo", "late");
    ws.retarget("local");
    await pending;
    assert.deepEqual(operations, ["create"]);
    assert.deepEqual(useWorkspace.getState().docs, {});
    assert.deepEqual(useWorkspace.getState().docHashes, {});
    assert.equal(useWorkspace.getState().loadError, null);
    assert.equal(useUI.getState().activeFile, "");
  });
});

test("SSH creation rejects stale directories and traversal before sending a request", async () => {
  const operations: unknown[] = [];
  await withRemoteTree(({ operation }) => operations.push(operation), async (ws) => {
    await ws.createDir("/repo-old", "subdir");
    await ws.createFile("/repo", "../other");
    await ws.createFile("/repo/../other", "new.txt");
    assert.deepEqual(operations, []);
    assert.ok(useWorkspace.getState().loadError);
  });
});

test("switching projects during the post-create listing keeps the new editor untouched", async () => {
  await withRemoteTree(({ operation, path }) => {
    if (operation === "list") {
      useWorkspace.setState({ root: "/next", entries: { "/next": [] } });
      return { ok: true, operation, path, entries: [] };
    }
    return { ok: true, operation, path, hash: "empty", bytes: 0 };
  }, async (ws) => {
    await ws.createFile("/repo", "late");
    assert.deepEqual(useWorkspace.getState().entries, { "/next": [] });
    assert.deepEqual(useWorkspace.getState().docs, {});
    assert.deepEqual(useWorkspace.getState().docHashes, {});
    assert.equal(useUI.getState().activeFile, "");
  });
});

test("local creation still uses the local port without remote hashes", async () => {
  const previous = useWorkspace.getState();
  const active = useUI.getState().activeFile;
  resetBackendContainerForTests();
  const ports = createBrowserBackendPorts();
  configureBrowserBackend(ports);
  try {
    seedLocalTree();
    await previous.createFile("D:/project", "new.txt");
    const path = "D:/project/new.txt";
    const state = useWorkspace.getState();
    assert.equal(state.loadError, null);
    assert.ok(state.entries["D:/project"].some((entry) => entry.path === path));
    assert.equal(state.docHashes[path], undefined);
    assert.equal(useUI.getState().activeFile, path);
  } finally {
    useWorkspace.setState(previous, true);
    useUI.getState().setActiveFile(active);
    resetBackendContainerForTests();
  }
});

test("SSH deletion keeps the reviewed hash and leaves the draft intact on conflict", async () => {
  const file = { name: "a.txt", path: "/repo/a.txt", isDir: false };
  const calls: Record<string, unknown>[] = [];
  await withRemoteTree((args) => {
    calls.push(args);
    return { ok: false, errorCode: "workspaceHashMismatch", currentHash: "changed" };
  }, async (ws) => {
    useWorkspace.setState({
      entries: { "/repo": [file] }, docs: { [file.path]: "draft" }, docHashes: { [file.path]: "opened" },
    });
    useUI.getState().setActiveFile(file.path);
    await ws.deleteEntry(file.path, false);
    assert.deepEqual(calls, [{ id: "prod-1", operation: "delete", path: file.path, expectedHash: "opened" }]);
    const state = useWorkspace.getState();
    assert.ok(state.loadError);
    assert.equal(state.docs[file.path], "draft");
    assert.equal(state.docHashes[file.path], "opened");
    assert.equal(useUI.getState().activeFile, file.path);
  });
});

test("SSH directory delete never recurses and only prunes caches after success", async () => {
  const dir = { name: "docs", path: "/repo/docs", isDir: true };
  const child = "/repo/docs/a";
  const calls: Record<string, unknown>[] = [];
  await withRemoteTree((args) => {
    calls.push(args);
    if (calls.length === 1) return { ok: false, errorCode: "workspaceDirectoryNotEmpty" };
    if (args.operation === "list") return { ok: true, operation: "list", entries: [] };
    return { ok: true, operation: "delete", path: dir.path, kind: "dir" };
  }, async (ws) => {
    useWorkspace.setState({
      entries: { "/repo": [dir], [dir.path]: [] }, expanded: { [dir.path]: true },
      docs: { [child]: "old", "/repo/docs2/a": "keep" }, docHashes: { [child]: "old" },
      conflicts: { [child]: { currentHash: null } },
    });
    await ws.deleteEntry(dir.path, true);
    assert.ok(useWorkspace.getState().loadError);
    assert.equal(useWorkspace.getState().docs[child], "old");
    assert.deepEqual(calls, [{ id: "prod-1", operation: "delete", path: dir.path }]);
    await ws.deleteEntry(dir.path, true);
    const state = useWorkspace.getState();
    assert.equal(state.loadError, null);
    assert.deepEqual(state.docs, { "/repo/docs2/a": "keep" });
    assert.deepEqual(state.docHashes, {});
    assert.deepEqual(state.conflicts, {});
    assert.deepEqual(state.entries, { "/repo": [] });
    assert.deepEqual(state.expanded, {});
  });
});

test("a switch while reading the SSH hash cancels deletion even if the host switches back", async () => {
  const file = { name: "a", path: "/repo/a", isDir: false };
  const operations: unknown[] = [];
  await withRemoteTree(({ operation, path }) => {
    operations.push(operation);
    return { ok: true, operation, path, content: "a", hash: "opened" };
  }, async (ws) => {
    useWorkspace.setState({ entries: { "/repo": [file] } });
    const pending = ws.deleteEntry(file.path, false);
    ws.retarget("local");
    ws.retarget("ssh:prod-1");
    await pending;
    assert.deepEqual(operations, ["read"]);
    assert.equal(useWorkspace.getState().loadError, null);
  });
});

test("retargeting to a remote host drops the previous host's tree and documents", () => {
  resetBackendContainerForTests();
  configureBrowserBackend(createBrowserBackendPorts());
  try {
    seedLocalTree();
    useWorkspace.getState().retarget("ssh:prod-1");

    const state = useWorkspace.getState();
    assert.equal(state.targetId, "ssh:prod-1");
    assert.equal(state.root, null, "the previous host's root is not valid here");
    assert.deepEqual(state.entries, {}, "tree entries name files on another machine");
    assert.deepEqual(state.docs, {}, "open documents came from another machine");
    assert.deepEqual(state.docHashes, {});
    assert.deepEqual(state.conflicts, {});
    assert.deepEqual(state.expanded, {});
    assert.equal(
      useUI.getState().activeFile,
      "",
      "an editor left open on the previous host's file would show foreign content under a remote path",
    );
  } finally {
    resetBackendContainerForTests();
  }
});

test("late SSH reads cannot populate or focus a file after switching hosts", async () => {
  resetBackendContainerForTests();
  const ports = createBrowserBackendPorts();
  const file = "/repo/main.ts";
  let finish!: (text: string) => void;
  const pending = new Promise<string>((resolve) => { finish = resolve; });
  ports.createWorkspaceFs = () => ({ ...ports.workspaceFs, readFile: () => pending });
  configureBrowserBackend(ports);
  try {
    const ws = useWorkspace.getState();
    ws.retarget("ssh:prod-1");
    const open = ws.openFile(file);
    const reload = ws.reloadFile(file);
    ws.retarget("local");
    ws.retarget("ssh:prod-1");
    finish("old workspace");
    await Promise.all([open, reload]);
    assert.equal(useWorkspace.getState().docs[file], undefined);
    assert.equal(useUI.getState().activeFile, "");
  } finally {
    resetBackendContainerForTests();
  }
});

test("retargeting to the same target is a no-op", () => {
  resetBackendContainerForTests();
  configureBrowserBackend(createBrowserBackendPorts());
  try {
    seedLocalTree();
    useWorkspace.getState().retarget(LOCAL_WORKSPACE_TARGET);

    const state = useWorkspace.getState();
    assert.equal(state.root, "D:/project", "an idempotent switch must not blank the tree");
    assert.equal(state.docs["D:/project/main.rs"], "fn main() {}");
    assert.equal(useUI.getState().activeFile, "D:/project/main.rs");
  } finally {
    resetBackendContainerForTests();
  }
});

test("project entry points are inert on a remote target", async () => {
  resetBackendContainerForTests();
  configureBrowserBackend(createBrowserBackendPorts());
  try {
    seedLocalTree();
    useWorkspace.getState().retarget("ssh:prod-1");
    const before = useWorkspace.getState();

    await useWorkspace.getState().openProject("D:/must-not-open");
    await useWorkspace.getState().pickProject();

    const after = useWorkspace.getState();
    assert.equal(after.root, before.root);
    assert.equal(after.targetId, "ssh:prod-1");
    assert.equal(after.switching, false);
    // The guard is now belt-and-braces rather than the thing holding the
    // invariant up: even without it, `fs()` resolves to a refusing port.
    assert.deepEqual(after.entries, {});
  } finally {
    resetBackendContainerForTests();
  }
});

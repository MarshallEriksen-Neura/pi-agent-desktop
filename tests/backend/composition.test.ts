import assert from "node:assert/strict";
import test from "node:test";
import {
  BackendContainerError,
  configureBrowserBackend,
  configureDesktopBackend,
  getBackendKind,
  getPort,
  resetBackendContainerForTests,
  type BackendPorts,
} from "../../src/lib/backend/composition/container";
import {
  DesktopInvokeError,
  normalizeDesktopInvokeError,
} from "../../src/lib/backend/desktop/invoke";
import type { PiManagementPort } from "../../src/lib/backend/ports/pi-management";
import type { RemoteControlPort } from "../../src/lib/backend/ports/remote-control";
import type { RemoteConversationsPort } from "../../src/lib/backend/ports/remote-conversations";
import type { RemotePiProfilePort } from "../../src/lib/backend/ports/remote-profiles";
import type { RemoteProviderSyncPort } from "../../src/lib/backend/ports/remote-provider-sync";
import type { RepositoryPort } from "../../src/lib/backend/ports/repository";
import type { RemoteTerminalPort } from "../../src/lib/backend/ports/remote-terminal";
import { unreachablePort } from "./fixtures/unreachable-port";
import type { WorkspaceFsPort } from "../../src/lib/backend/ports/workspace-fs";
import { createUnsupportedRemoteWorkspaceFsPort } from "../../src/lib/backend/ports/remote-workspace-fs";

const workspaceFs = (label: string): WorkspaceFsPort => ({
  root: async () => label,
  listDir: async () => [],
  indexFiles: async () => ({ paths: [], truncated: false }),
  readFile: async () => "",
  readFileBase64: async () => "",
  writeFile: async () => undefined,
  createFile: async () => undefined,
  createDir: async () => undefined,
  deleteEntry: async () => undefined,
  renameEntry: async () => undefined,
});

function fakePorts(label = "fake"): BackendPorts {
  return {
    piProcess: {
      taskId: "default",
      start: async () => undefined,
      send: async () => undefined,
      stop: async () => undefined,
      onLine: () => () => undefined,
      onStderr: () => () => undefined,
      onExit: () => () => undefined,
    },
    createPiProcess: () => ({
      taskId: "default",
      start: async () => undefined,
      send: async () => undefined,
      stop: async () => undefined,
      onLine: () => () => undefined,
      onStderr: () => () => undefined,
      onExit: () => () => undefined,
    }),
    sessionRepository: {
      list: async () => [],
      load: async () => [],
      readNativeTranscript: async () => null,
      save: async () => undefined,
      rename: async () => undefined,
      delete: async () => undefined,
      listTrash: async () => [],
      restoreTrash: async () => undefined,
      purgeTrash: async () => undefined,
      generateTitle: async () => label,
      generateCommitMessage: async () => label,
    },
    workspaceFs: workspaceFs(label),
    repository: unreachablePort<RepositoryPort>("repository"),
    // Mirrors the real compositions: a remote target must not resolve to the
    // local port, or this fixture would hide the property the refactor adds.
    createWorkspaceFs: (targetId) =>
      targetId && targetId !== "local"
        ? createUnsupportedRemoteWorkspaceFsPort(targetId)
        : workspaceFs(label),
    projectCatalog: {
      resolve: async (path) => path,
      commit: async (path) => path,
      pick: async () => null,
      listRecent: async () => [],
      removeRecent: async () => [],
      commitRemote: async () => [],
      browse: async () => ({ path: "/", entries: [] }),
    },
    providerAuth: {
      listProviders: async () => [],
      beginLogin: async () => undefined,
      answerPrompt: async () => undefined,
      cancelLogin: async () => undefined,
      logout: async () => undefined,
      onEvent: () => () => undefined,
    },
    piConfiguration: {
      readSettings: async () => ({ path: "", exists: false, content: "" }),
      writeSettings: async () => undefined,
      readMcpConfig: async () => ({ path: "", exists: false, content: "" }),
      writeMcpConfig: async () => undefined,
      openMcpConfigDirectory: async () => undefined,
      checkMcpAdapter: async () => ({ installed: false, otherConfigPaths: [] }),
      discoverMcpSources: async () => [],
      fetchModels: async () => [],
      runPiCli: async () => ({ code: 0, stdout: "", stderr: "" }),
      runSkillsCli: async () => ({ code: 0, stdout: "", stderr: "" }),
      searchSkills: async () => [],
      checkPiCliUpdate: async () => ({
        installed: null,
        latest: null,
        updateAvailable: false,
      }),
      applyPiCliUpdate: async () => ({ output: null }),
      readSkillFile: async () => "",
      listSkillDirectory: async () => [],
      readPackageLock: async () => null,
    },
    createPiManagement: () => unreachablePort<PiManagementPort>("createPiManagement"),
    createMcpConfiguration: () => unreachablePort<ReturnType<BackendPorts["createMcpConfiguration"]>>("createMcpConfiguration"),
    createModelConfiguration: () => unreachablePort<ReturnType<BackendPorts["createModelConfiguration"]>>("createModelConfiguration"),
    window: {
      close: async () => undefined,
      quit: async () => undefined,
      focus: async () => undefined,
      setFocus: async () => undefined,
      show: async () => undefined,
      hide: async () => undefined,
      minimize: async () => undefined,
      unminimize: async () => undefined,
      toggleMaximize: async () => undefined,
      isMaximized: async () => false,
      isVisible: async () => true,
      isMinimized: async () => false,
      startDragging: async () => undefined,
      setTitle: async () => undefined,
      confirm: async () => true,
      onCloseRequested: async () => () => undefined,
      onEvent: async () => () => undefined,
      emit: async () => undefined,
    },
    notification: {
      requestPermission: async () => false,
      getPermission: () => "unsupported",
      refreshPermission: async () => "unsupported",
      show: () => undefined,
    },
    updater: {
      getCurrentVersion: async () => "0.0.0",
      check: async () => ({
        configured: false,
        repoUrl: "",
        currentVersion: "0.0.0",
        latestVersion: null,
        latestCommit: null,
        updateAvailable: false,
      }),
      downloadAndInstall: async () => undefined,
      relaunch: async () => undefined,
    },
    assetUrl: {
      convertFileSrc: (path) => path,
    },
    petWindow: {
      prewarm: async () => undefined,
      show: async () => undefined,
      hide: async () => undefined,
      toggle: async () => false,
      setPosition: async () => undefined,
      listCustomPets: async () => [],
      onStateUpdate: async () => () => undefined,
      onConfigUpdate: async () => () => undefined,
      onWindowReady: async () => () => undefined,
      onRestoreMain: async () => () => undefined,
      emitStateUpdate: async () => undefined,
      emitConfigUpdate: async () => undefined,
      emitWindowReady: async () => undefined,
      emitRestoreMain: async () => undefined,
    },
    externalNavigation: {
      open: async () => undefined,
      openHtmlFile: async () => undefined,
    },
    fileDrop: {
      onDrag: async () => () => undefined,
    },
    /* The LAN gateway has no place in container wiring tests, and no test in
       this suite reaches either port. Rejecting rather than returning empty
       snapshots keeps that true: a stub that answers plausibly would let a
       future test pass against a fake that proves nothing. */
    remoteControl: unreachablePort<RemoteControlPort>("remoteControl"),
    weixin: unreachablePort<BackendPorts["weixin"]>("weixin"),
    remoteConversations: unreachablePort<RemoteConversationsPort>("remoteConversations"),
    remoteProfiles: unreachablePort<RemotePiProfilePort>("remoteProfiles"),
    remoteProviderSync: unreachablePort<RemoteProviderSyncPort>("remoteProviderSync"),
    remoteTerminal: unreachablePort<RemoteTerminalPort>("remoteTerminal"),
  } satisfies BackendPorts;
}

test("container fails closed before configuration", () => {
  resetBackendContainerForTests();
  assert.equal(getBackendKind(), "unconfigured");
  assert.throws(
    () => getPort("piProcess"),
    (error) =>
      error instanceof BackendContainerError &&
      error.code === "unconfigured" &&
      error.portName === "piProcess"
  );
});

test("desktop and browser configuration expose independently named ports", async () => {
  resetBackendContainerForTests();
  configureDesktopBackend(fakePorts("desktop"));
  assert.equal(getBackendKind(), "desktop-tauri");
  assert.equal(await getPort("workspaceFs").root(), "desktop");

  resetBackendContainerForTests();
  configureBrowserBackend(fakePorts("browser"));
  assert.equal(getBackendKind(), "browser-preview");
  assert.equal(await getPort("sessionRepository").generateTitle({
    prompt: "",
    provider: null,
    modelId: null,
    cwd: null,
  }), "browser");
});

test("container rejects duplicate configuration until explicit reset", () => {
  resetBackendContainerForTests();
  configureBrowserBackend(fakePorts());
  assert.throws(
    () => configureDesktopBackend(fakePorts()),
    (error) =>
      error instanceof BackendContainerError &&
      error.code === "already-configured" &&
      error.backendKind === "browser-preview"
  );
});

test("desktop invoke errors preserve command and classify common failures", () => {
  const denied = normalizeDesktopInvokeError(
    "dialog",
    new Error("dialog.confirm not allowed. Command not found")
  );
  assert.ok(denied instanceof DesktopInvokeError);
  assert.equal(denied.command, "dialog");
  assert.equal(denied.kind, "permission-denied");

  const args = normalizeDesktopInvokeError("pi_start", "invalid args: missing executionBinding");
  assert.equal(args.kind, "invalid-args");
});

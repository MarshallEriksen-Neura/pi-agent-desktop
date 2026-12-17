import { mockAssetUrlPort } from "../mock/asset-url";
import { mockExternalNavigationPort } from "../mock/external-navigation";
import { mockNotificationPort } from "../mock/notification";
import { mockPetWindowPort } from "../mock/pet-window";
import { createMockRepositoryPort } from "../mock/repository";
import { createMockPiConfigurationPort } from "../mock/pi-configuration";
import { localMcpConfiguration } from "../ports/mcp-configuration";
import { createBrowserPiManagementFactory } from "../browser/pi-management";
import { createMockPiProcessPort } from "../mock/pi-process";
import { createMockProjectCatalogPort } from "../mock/project-catalog";
import { mockProviderAuthPort } from "../mock/provider-auth";
import { createMockRemoteControlPort } from "../mock/remote-control";
import { mockWeixinPort } from "../mock/weixin";
import { mockRemoteProviderSyncPort } from "../mock/remote-provider-sync";
import { createMockRemotePiProfilePort } from "../mock/remote-profiles";
import { mockRemoteConversationsPort } from "../mock/remote-conversations";
import { createMockSessionRepositoryPort } from "../mock/session-repository";
import { mockUpdaterPort } from "../mock/updater";
import { mockWindowPort } from "../mock/window";
import { createMockWorkspaceFsPort } from "../mock/workspace-fs";
import { createUnsupportedRemoteWorkspaceFsPort } from "../ports/remote-workspace-fs";
import { createUnsupportedFileDropPort } from "../ports/file-drop";
import { createUnsupportedRemoteTerminalPort } from "../ports/remote-terminal";
import {
  configureBrowserBackend,
  type BackendPorts,
} from "./container";

export function createBrowserBackendPorts(): BackendPorts {
  // One instance, shared by both entries: the mock keeps its documents in
  // memory, so handing out a fresh port per call would silently discard writes.
  const workspaceFs = createMockWorkspaceFsPort();
  const createPiManagement = createBrowserPiManagementFactory();
  const piConfiguration = createMockPiConfigurationPort();
  return {
    piProcess: createMockPiProcessPort(),
    createPiProcess: (taskId) => createMockPiProcessPort(taskId),
    sessionRepository: createMockSessionRepositoryPort(),
    remoteProfiles: createMockRemotePiProfilePort(),
    remoteTerminal: createUnsupportedRemoteTerminalPort(),
    remoteProviderSync: mockRemoteProviderSyncPort,
    workspaceFs,
    repository: createMockRepositoryPort(),
    // The preview has no SSH transport at all, so an SSH binding must refuse
    // here too — resolving it to the mock would make remote browsing look
    // implemented in preview and absent on desktop.
    createWorkspaceFs: (targetId) =>
      targetId && targetId !== "local"
        ? createUnsupportedRemoteWorkspaceFsPort(targetId)
        : workspaceFs,
    projectCatalog: createMockProjectCatalogPort(),
    providerAuth: mockProviderAuthPort,
    remoteControl: createMockRemoteControlPort(),
    weixin: mockWeixinPort,
    remoteConversations: mockRemoteConversationsPort,
    piConfiguration,
    createMcpConfiguration: (binding, root) => {
      if (binding.kind === "local") return localMcpConfiguration(piConfiguration, root);
      const unsupported = async (): Promise<never> => { throw new Error("remote-mcp-unavailable-in-preview"); };
      return { inspectStatus: unsupported, readMcpConfig: unsupported, writeMcpConfig: unsupported,
        checkMcpAdapter: unsupported, discoverMcpSources: unsupported, openMcpConfigDirectory: unsupported, installAdapter: unsupported };
    },
    createModelConfiguration: (binding) => {
      if (binding.kind === "local") return { kind: "local", port: piConfiguration };
      const unsupported = async (): Promise<never> => { throw new Error("remote-models-unavailable-in-preview"); };
      return { kind: "ssh", port: { read: unsupported, mutate: unsupported, setEnabled: unsupported, fetchModels: unsupported } };
    },
    createPiManagement,
    window: mockWindowPort,
    notification: mockNotificationPort,
    updater: mockUpdaterPort,
    assetUrl: mockAssetUrlPort,
    petWindow: mockPetWindowPort,
    externalNavigation: mockExternalNavigationPort,
    // A page receives `File` objects, never paths — there is nothing to insert.
    fileDrop: createUnsupportedFileDropPort(),
  };
}

export function installBrowserBackend(): void {
  configureBrowserBackend(createBrowserBackendPorts());
}

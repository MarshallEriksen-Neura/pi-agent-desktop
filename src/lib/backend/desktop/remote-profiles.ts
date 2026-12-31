import type {
  LauncherCapabilities,
  LauncherInstallResult,
  LauncherUpgradeResult,
  RemotePiProfile,
  RemotePiProfileInput,
  RemoteReadinessReport,
} from "../ports/execution-target";
import { Channel } from "@tauri-apps/api/core";
import type {
  RemotePiProfilePort, RemoteTaskHandle, RemoteTaskReport, RemoteUploadProgress, RemoteUploadResult,
} from "../ports/remote-profiles";
import { desktopInvoke } from "./invoke";

export const desktopRemotePiProfilePort: RemotePiProfilePort = {
  async uploadFiles(request, onProgress, signal) {
    if (signal.aborted) throw new Error("uploadCancelled");
    const progress = new Channel<RemoteUploadProgress>();
    progress.onmessage = onProgress;
    const cancel = () => {
      void desktopInvoke("remote_upload_cancel", { id: progress.id }).catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await desktopInvoke<RemoteUploadResult[]>("remote_upload_files", { request, progress });
    } finally {
      signal.removeEventListener("abort", cancel);
      progress.onmessage = () => {};
    }
  },
  taskControl: (request) => desktopInvoke("remote_task_control", { ...request }),
  remoteSessions: (profileId, profileRevision, request) =>
    desktopInvoke("remote_sessions", { profileId, profileRevision, request }),
  list: () => desktopInvoke<RemotePiProfile[]>("remote_profiles_list"),
  save: (profile: RemotePiProfileInput) =>
    desktopInvoke<RemotePiProfile>("remote_profile_save", { profile }),
  delete: (id: string) => desktopInvoke<void>("remote_profile_delete", { id }),
  preflight: (id: string) =>
    desktopInvoke<RemoteReadinessReport>("remote_profile_preflight", { id }),
  checkDraft: (profile: RemotePiProfileInput) =>
    desktopInvoke<RemoteReadinessReport>("remote_profile_check_draft", { profile }),
  installLauncher: (host: string, launcherPath?: string) =>
    desktopInvoke<LauncherInstallResult>("remote_profile_install_launcher", {
      host,
      launcherPath: launcherPath ?? null,
    }),
  capabilities: (id: string) =>
    desktopInvoke<LauncherCapabilities>("remote_profile_capabilities", { id }),
  autoUpgradeLauncher: (id: string) =>
    desktopInvoke<LauncherUpgradeResult>("remote_launcher_autoupgrade", { id }),
  ensureTask: (request) =>
    desktopInvoke<RemoteTaskHandle>("remote_task_ensure", {
      profileId: request.profileId,
      profileRevision: request.profileRevision,
      expectedServerId: request.expectedServerId,
      remoteTaskId: request.remoteTaskId,
      previousTaskId: request.previousTaskId ?? null,
      remoteCwd: request.remoteCwd,
      resumePath: request.resumePath ?? null,
      ...(request.expectedNativeSessionId ? { expectedNativeSessionId: request.expectedNativeSessionId } : {}),
    }),
  taskStatus: (profileId, remoteTaskId, expectedServerId, profileRevision) =>
    desktopInvoke<RemoteTaskReport>("remote_task_status", { profileId, remoteTaskId, expectedServerId, profileRevision }),
  stopTask: (profileId, remoteTaskId, expectedServerId, profileRevision, controllerId) =>
    desktopInvoke<RemoteTaskReport>("remote_task_stop", { profileId, remoteTaskId, expectedServerId, profileRevision, controllerId }),
  reapTasks: (profileId: string) =>
    desktopInvoke<unknown>("remote_task_reap", { profileId }),
  sshConfigHosts: () => desktopInvoke<string[]>("ssh_config_hosts"),
};

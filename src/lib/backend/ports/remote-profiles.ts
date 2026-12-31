import type {
  LauncherCapabilities,
  LauncherInstallResult,
  LauncherUpgradeResult,
  RemotePiProfile,
  RemotePiProfileInput,
  RemoteReadinessReport,
} from "./execution-target";

export interface RemoteTaskEnsureRequest {
  profileId: string;
  profileRevision?: number;
  expectedServerId?: string;
  /** Write-ahead id to start or reattach. Detached starts must always supply it. */
  remoteTaskId: string;
  /** Old spent id, recorded only for remote journal diagnostics. */
  previousTaskId?: string;
  /** Where pi runs — a per-conversation choice, not a profile setting. */
  remoteCwd: string;
  resumePath?: string;
  expectedNativeSessionId?: string;
}

/**
 * What `--status` reports, as the desktop sees it.
 *
 * These are **process** states. The four *connection* states the UI shows are derived
 * from these plus what the desktop knows about its own channel — see
 * `src/lib/pi/remote-connection-state.ts`.
 */
export interface RemoteTaskReport {
  remoteTaskId: string;
  state: "starting" | "running" | "stopping" | "exited";
  /** `true` when the death was never witnessed — the supervisor was gone when asked. */
  stale: boolean;
  /** `false` when the task directory is gone: a spent id, not a failure. */
  exists: boolean;
  pid?: number | null;
  piAlive: boolean;
  exitCode?: number | null;
  stopRequestedAt?: number | null;
  stopConfirmedAt?: number | null;
  baseSequence?: number | null;
  nextSequence?: number | null;
}

export interface RemoteTaskHandle {
  /** The id to put on the binding and persist with the conversation. */
  remoteTaskId: string;
  state: "starting" | "running" | "stopping" | "exited";
  pid?: number | null;
  supervisorPid?: number | null;
  startedAt?: number | null;
  /**
   * Set when a new id had to be minted because the previous task was dead.
   *
   * One `remoteTaskId` is one remote pi process for its whole life, so a caller holding a
   * cursor into the old journal must treat its transcript as ended, not continued.
   */
  previousTaskId?: string | null;
  /** `true` when this call started the task rather than finding it alive. */
  started: boolean;
  /** Oldest sequence still retained, so a stale cursor is detectable before attaching. */
  baseSequence?: number | null;
  nextSequence?: number | null;
}

export interface RemoteProjectSummary {
  cwd: string;
  updatedAt: number;
  busyTaskCount?: number;
}

export interface RemoteSessionSummary {
  id: string;
  name: string;
  nameSource?: "metadata" | "native" | "prompt";
  preview: string;
  createdAt: number;
  updatedAt: number;
  taskId?: string;
  busy?: boolean;
  trashed?: boolean;
  deletedAt?: number;
  version?: string;
  metadataVersion?: string;
}

export type RemoteSessionsRequest = { expectedServerId?: string } & (
  | { operation: "projects" }
  | { operation: "list"; cwd: string }
  | { operation: "sync"; cwd: string; expectedServerId: string; known: { id: string; version: string }[] }
  | { operation: "read" | "activate"; cwd: string; sessionId: string }
  | { operation: "trash" | "restore"; cwd: string; sessionId: string; expectedMetadataVersion: string }
  | { operation: "rename"; cwd: string; sessionId: string; name: string; expectedMetadataVersion: string }
);

export interface RemoteSessionsReply {
  ok: true;
  serverId: string;
  cwd?: string;
  projects?: RemoteProjectSummary[];
  sessions?: RemoteSessionSummary[];
  changes?: RemoteSessionSummary[];
  removedIds?: string[];
  session?: RemoteSessionSummary;
  transcript?: string;
  resumePath?: string;
}

export type RemoteTaskControlOperation = "inspect" | "acquire" | "renew" | "takeover" | "release";

export interface RemoteTaskControlRequest {
  profileId: string;
  profileRevision: number;
  remoteTaskId: string;
  expectedServerId: string;
  controllerId: string;
  operation: RemoteTaskControlOperation;
}

export interface RemoteTaskControlReply {
  ok: true;
  owned: boolean;
  occupied: boolean;
  expiresAt: number | null;
  remainingMs: number;
}

export interface RemoteUploadRequest {
  profileId: string;
  profileRevision: number;
  expectedServerId?: string;
  directory: string;
  dialogTitle: string;
  /** Echo the last native drop exactly. Omission opens the native file picker. */
  droppedPaths?: string[];
}

export interface RemoteUploadProgress {
  index: number;
  total: number;
  name: string;
  stage: "hashing" | "sending" | "verifying";
  percent: number;
}

export interface RemoteUploadResult {
  name: string;
  errorCode: string | null;
}

export interface RemotePiProfilePort {
  /** The OS picker or an actual drop grants access. Results only contain basenames. */
  uploadFiles(
    request: RemoteUploadRequest,
    onProgress: (progress: RemoteUploadProgress) => void,
    signal: AbortSignal,
  ): Promise<RemoteUploadResult[]>;
  taskControl?(request: RemoteTaskControlRequest): Promise<RemoteTaskControlReply>;
  remoteSessions?(
    profileId: string,
    profileRevision: number,
    request: RemoteSessionsRequest
  ): Promise<RemoteSessionsReply>;
  list(): Promise<RemotePiProfile[]>;
  save(profile: RemotePiProfileInput): Promise<RemotePiProfile>;
  delete(id: string): Promise<void>;
  /** Checks a stored profile — used before switching a conversation over. */
  preflight(id: string): Promise<RemoteReadinessReport>;
  /**
   * Checks an unsaved draft, so the form can validate before it persists
   * anything. Rejects on field-shape errors; anything the remote host reports
   * comes back in the checklist.
   */
  checkDraft(profile: RemotePiProfileInput): Promise<RemoteReadinessReport>;
  /**
   * Copies the launcher to the host and returns the absolute path it landed on.
   * Omit `launcherPath` to resolve `$HOME/.local/bin/pi-desktop-launcher`, which
   * needs no sudo.
   */
  installLauncher(host: string, launcherPath?: string): Promise<LauncherInstallResult>;
  /**
   * Asks a stored profile's launcher what it supports. Resolves even when the
   * launcher is too old to answer — see `LauncherCapabilities`.
   */
  capabilities(id: string): Promise<LauncherCapabilities>;
  /**
   * Brings the host's launcher up to this build when that is safe, and reports what
   * it decided. Idempotent, and one SSH round trip when there is nothing to do.
   *
   * Resolves for every outcome including failure — see `LauncherUpgradeOutcome`. A
   * caller invokes this on the way to doing something else, and must not have its own
   * work turned into an error by a host that could not be probed.
   */
  autoUpgradeLauncher(id: string): Promise<LauncherUpgradeResult>;
  /**
   * Idempotently start or reattach the caller's durable write-ahead task id.
   * The caller must persist the id before invoking this host operation; `pi_start`
   * then only has to attach.
   */
  ensureTask(request: RemoteTaskEnsureRequest): Promise<RemoteTaskHandle>;
  /**
   * What the host says a task is doing.
   *
   * The only way out of `lost`: a partitioned pi stays alive for ~2h after the local
   * transport gives up at 24.2s, so the desktop cannot infer this and must not guess.
   */
  taskStatus(profileId: string, remoteTaskId: string, expectedServerId?: string, profileRevision?: number): Promise<RemoteTaskReport>;
  /**
   * Stop the remote task itself — not the channel to it.
   *
   * Separate from closing the attach, because those are different intents: "I am done
   * looking at this" versus "stop working". Conflating them would make closing a window
   * kill remote work, which is the opposite of why detached mode exists.
   */
  stopTask(
    profileId: string,
    remoteTaskId: string,
    expectedServerId?: string,
    profileRevision?: number,
    controllerId?: string,
  ): Promise<RemoteTaskReport>;
  /** Opportunistic housekeeping — reap orphans and expired task directories. */
  reapTasks(profileId: string): Promise<unknown>;
  /** `Host` aliases from the local `~/.ssh/config`; empty when there is none. */
  sshConfigHosts(): Promise<string[]>;
}

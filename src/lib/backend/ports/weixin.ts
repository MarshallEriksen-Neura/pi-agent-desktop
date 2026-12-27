import type { ExecutionBinding } from "./execution-target";

export interface WeixinTarget {
  id: string;
  kind: "local" | "ssh";
  label: string;
  detail: string;
}

export type WeixinPowerMode = "off" | "ac" | "always";

export interface WeixinPowerStatus {
  mode: WeixinPowerMode;
  state: "off" | "disconnected" | "battery" | "active" | "unavailable" | "error";
}

export type WeixinServerAction = "status" | "install" | "configure" | "pair" | "pin" | "cancelPair"
  | "start" | "stop" | "answerQuestion" | "installProgress";

export interface WeixinInstallProgress {
  stage: "checking" | "downloadingChecksum" | "downloading" | "verifying" | "uploading"
    | "confirmingUpload" | "settingUp" | "configuring";
  completedBytes?: number | null;
  totalBytes?: number | null;
}

export interface WeixinQuestion {
  taskId: number;
  revision: string;
  prompt: string;
  feedback?: string | null;
}

export interface WeixinQuestionReply {
  taskId: number;
  revision: string;
  text: string;
}

export interface WeixinSshWorkspace {
  host: string;
  path: string;
  label?: string;
  launcherPath?: string;
  piExecutable?: string;
}

export interface WeixinDesktopWorkspace {
  deviceId: string;
  workspaceId: string;
  label: string;
}

export interface WeixinDesktopWorkerStatus {
  phase: "off" | "connecting" | "online" | "offline";
  profileId?: string | null;
  deviceId?: string | null;
  workspaceIds: string[];
}

export interface WeixinWorkerHealth {
  id: string;
  label: string;
  kind: "local" | "ssh" | "desktop";
  detail: string;
  online: boolean | null;
}

export interface WeixinServerInput {
  profileId: string;
  action: WeixinServerAction;
  workspaces?: string[];
  sshWorkspaces?: WeixinSshWorkspace[];
  desktopWorkspaces?: WeixinDesktopWorkspace[];
  pin?: string;
  replies?: WeixinReplies;
  questionReply?: WeixinQuestionReply;
}

export interface WeixinServerStatus {
  available: boolean;
  running: boolean;
  awaitingInput?: boolean;
  question?: WeixinQuestion | null;
  installed: boolean;
  version?: string | null;
  phase?: string | null;
  qr?: string | null;
  error?: string | null;
  bootEnabled?: boolean | null;
  enabled?: boolean | null;
  linger?: boolean | null;
  linked?: boolean | null;
  workspaces?: string[] | null;
  sshWorkspaces?: WeixinSshWorkspace[] | null;
  desktopWorkspaces?: WeixinDesktopWorkspace[] | null;
  workerHealth?: WeixinWorkerHealth[] | null;
  installProgress?: WeixinInstallProgress | null;
  autoUpdate?: "pending" | "updating" | "retry" | null;
}

/** Login credentials, routing details and the polling cursor stay in the native process. */
export interface WeixinStatus {
  phase: "idle" | "starting" | "qr" | "scanned" | "pin" | "connected" | "retrying"
    | "expired" | "error" | "paused" | "restoring" | "reauth";
  qr?: string | null;
  targetIds: string[];
  activeId?: string | null;
  busy: boolean;
  awaitingInput?: boolean;
  question?: WeixinQuestion | null;
  account?: string | null;
  autoConnect: boolean;
  remembered: boolean;
  lastReceivedAt?: number | null;
  lastSentAt?: number | null;
  queued: number;
  power?: WeixinPowerStatus;
  serverProfileId?: string | null;
  desktopWorker?: WeixinDesktopWorkerStatus | null;
  error?: "network" | "auth" | "send" | "protocol" | "target" | "storage" | "busy" | "limited"
    | "managedRemotely" | null;
}

export type WeixinReplies = Record<
  "help" | "busy" | "ready" | "stopped" | "fresh" | "failed" | "invalid" | "local" | "tooLong"
    | "started" | "queued" | "unknown" | "confirm" | "missing" | "empty" | "elapsed" | "more" | "done",
  string
> & {
  menu?: Record<
    "sessions" | "models" | "choice" | "next" | "back" | "expired" | "changedSession"
      | "changedModel" | "emptySessions" | "emptyModels" | "failedModels" | "modelTimeout" | "untitled"
      | "providers" | "useDefault" | "defaultModel" | "dashboard" | "newSession"
      | "workspaces" | "tasks" | "status" | "workspaceLabel" | "sessionLabel"
      | "modelLabel" | "statusLabel" | "queue" | "latestResult" | "stop" | "loadingModels"
      | "offline" | "online" | "waitingTarget" | "routePrompt" | "waitForTarget" | "routeFooter",
    string
  >;
  attachment?: Record<string, string>;
  interaction?: Record<
    "waiting" | "unavailable" | "expired" | "choose" | "text" | "confirm" | "invalid"
      | "accepted" | "cancelled" | "show" | "stale",
    string
  >;
};

export interface WeixinRecord {
  id: number;
  conversationId?: number;
  targetId: string;
  label: string;
  kind: "local" | "ssh" | "desktop";
  prompt: string;
  answer: string;
  state: "queued" | "running" | "awaiting_input" | "confirm" | "unknown" | "done" | "failed" | "stopped"
    | "interaction_unavailable" | "interaction_expired" | "offline" | "waiting_target";
  createdAt: number;
  canFork: boolean;
  serverProfileId?: string | null;
}

export interface WeixinSessionFork {
  projectRoot: string;
  executionBinding: ExecutionBinding;
  sessionPath: string;
}

export interface WeixinPort {
  history(beforeId?: number): Promise<WeixinRecord[]>;
  forkSession(id: number, serverProfileId?: string | null): Promise<WeixinSessionFork>;
  targets(): Promise<WeixinTarget[]>;
  status(): Promise<WeixinStatus>;
  replyToQuestion(reply: WeixinQuestionReply): Promise<void>;
  connect(targetIds: string[], replies: WeixinReplies, remember: boolean): Promise<WeixinStatus>;
  configure(targetIds: string[], autoConnect: boolean, replies: WeixinReplies): Promise<WeixinStatus>;
  pause(): Promise<WeixinStatus>;
  resume(): Promise<WeixinStatus>;
  pin(pin: string): Promise<WeixinStatus>;
  disconnect(): Promise<WeixinStatus>;
  setPowerMode(mode: WeixinPowerMode): Promise<WeixinPowerStatus>;
  configureDesktopWorker(profileId: string, workspaceIds: string[]): Promise<WeixinDesktopWorkerStatus>;
  manageServer(input: WeixinServerInput): Promise<WeixinServerStatus>;
}

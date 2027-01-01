"use client";

import { create } from "zustand";
import { getChatStore, clearChatStore, clearChatStores, type ChatMessage } from "./chat";
import { restoreDrawingPrompts } from "./direct-image-context";
import { getPiStore, clearPiStore, clearPiStores } from "./store";
import { getPiClient, disposeAllPiClients, disposePiClient } from "./client";
import { prepareRemoteBinding } from "./remote-task-binding";
import {
  cleanCachedRemoteName, fetchRemoteHistory, mergeRemoteHistory, remoteHistoryUnsupported,
  remoteSessionName, requestRemoteSessions,
} from "./remote-session-history";
import {
  nativeSnapshotFromJsonl,
  preserveTranscriptRowKeys,
  sessionEntriesToChatMessages,
  type PiEntriesSnapshot,
} from "./session-transcript";
import { foldPlan, usePlan } from "./plan";
import { useExtUi } from "./ext-ui";
import { t, type TFunc } from "../i18n";
import type { GenerateTitleInput, SessionRepositoryPort, SessionScope } from "../backend/ports";
import type { ExecutionBinding } from "../backend/ports/execution-target";
import { piManagementTargetKey } from "../backend/ports/pi-management";
import type { RemoteSessionSummary } from "../backend/ports/remote-profiles";
import type { WeixinSessionFork } from "../backend/ports/weixin";
import { getBackendKind, getPort } from "../backend/composition/container";
import {
  readCurrentPiSessionPath,
  getCurrentPiModel,
  syncPiSessionName,
} from "../orchestration/session-lifecycle";
import { setActiveTaskId, getActiveTaskId, setSessionTitle, setFocusSessionHandler } from "./task-context";
import { DEFAULT_TASK_ID } from "../backend/ports/pi-process";
import { workspaceTargetIdFor, type WorkspaceTargetId } from "../workspace-target";
const LOCAL_EXECUTION_BINDING: ExecutionBinding = { kind: "local", targetId: "local" };

/**
 * Chat-session history — zustand in front, SQLite (Tauri/Rust) behind.
 * In the browser preview (mock transport) it falls back to localStorage so a
 * refresh still restores the conversation.
 *
 * Each record stores the desktop-side transcript (messages JSON) plus pi's
 * `sessionPath`, so switching a session both repaints the UI instantly and
 * points the pi process back at the matching session file.
 *
 * History is scoped per project root: the sidebar only ever lists conversations
 * belonging to the open project, and switching projects swaps the whole list.
 * Cross-project sessions must stay invisible — resuming one would point pi at a
 * session file recorded under a different cwd.
 *
 * Parallel tasks: every session owns its own pi process (keyed by the session
 * id via `task-context`), so switching conversations no longer restarts or
 * kills a running task — background tasks keep streaming into their own stores.
 */

export interface ChatSessionMeta {
  id: string;
  name: string;
  sessionPath: string;
  preview: string;
  /** Canonical project root this conversation belongs to ("" in browser preview). */
  projectRoot: string;
  /** Target identity is persisted with the transcript; old rows default to local. */
  executionBinding?: ExecutionBinding;
  /** Stable Pi authority identity; null until Pi materializes a new session. */
  authoritySessionId?: string | null;
  source?: "cache" | "native";
  remoteServerId?: string;
  remoteBusy?: boolean;
  /** Compare the original server title on legacy writes, even after recovering a local title. */
  remoteCatalogName?: string;
  remoteMetadataVersion?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TrashedSessionMeta {
  tombstoneId: number;
  sessionId: string;
  name: string;
  sessionPath: string;
  preview: string;
  projectRoot: string;
  executionBinding?: ExecutionBinding;
  targetKey: string;
  authoritySessionId?: string | null;
  source?: "cache" | "native";
  createdAt: number;
  updatedAt: number;
  deletedAt: number;
  trashFile?: string | null;
  trashDirectory?: string | null;
  remoteServerId?: string;
  remoteMetadataVersion?: string;
}

/** A display fallback must never become a persisted name or suppress title recovery. */
export function sessionDisplayName(session: ChatSessionMeta | TrashedSessionMeta, translate: TFunc): string {
  const name = session.name.trim();
  if (name) return name;
  if (session.executionBinding?.kind === "ssh" && (session.authoritySessionId || session.sessionPath || session.preview)) {
    const time = new Date(session.createdAt).toLocaleString(undefined, {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
    });
    return translate("session.untitledHistory", { time });
  }
  return translate("session.untitled");
}

interface SessionsStore {
  sessions: ChatSessionMeta[];
  trashedSessions: TrashedSessionMeta[];
  trashLoaded: boolean;
  remoteServerId: string | null;
  remoteHistoryUnavailable: boolean;
  refreshRemoteHistory: (silent?: boolean) => Promise<void>;
  remoteRecords?: RemoteSessionSummary[];
  activeId: string | null;
  initialized: boolean;
  /** Project root the current list is scoped to. */
  projectRoot: string;
  /** Currently selected target for newly created conversations. */
  executionBinding: ExecutionBinding;
  setExecutionBinding: (binding: ExecutionBinding) => void;
  switchExecutionTarget: (binding: ExecutionBinding, localProjectRoot: string) => Promise<void>;

  init: (projectRoot: string) => Promise<void>;
  /** Re-scope history to another project (called after the workspace switches). */
  switchProject: (projectRoot: string) => Promise<void>;
  newSession: () => Promise<void>;
  openWeixinFork: (fork: WeixinSessionFork, name: string, activateWorkspace: () => void) => Promise<void>;
  switchSession: (id: string) => Promise<void>;
  renameSession: (id: string, name: string, expected?: ChatSessionMeta) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  loadTrash: () => Promise<void>;
  restoreTrashedSession: (tombstoneId: number, expected?: TrashedSessionMeta) => Promise<void>;
  purgeTrashedSession: (tombstoneId: number) => Promise<void>;
  emptyTrash: () => Promise<void>;
}

export function executionTargetKey(binding: ExecutionBinding): string {
  return binding.kind === "ssh" ? `ssh:${binding.profileId}` : "local";
}

function sessionScope(meta: Pick<ChatSessionMeta, "projectRoot" | "executionBinding">): SessionScope {
  return {
    targetKey: executionTargetKey(meta.executionBinding ?? LOCAL_EXECUTION_BINDING),
    projectRoot: projectKey(meta.projectRoot),
  };
}

export function executionScopeKey(binding: ExecutionBinding, localProjectRoot: string): string {
  if (binding.kind === "local") return projectKey(localProjectRoot);
  return `ssh:${encodeURIComponent(binding.profileId)}:${encodeURIComponent(binding.remoteCwd)}`;
}

function sameExecutionScope(
  left: ExecutionBinding | undefined,
  right: ExecutionBinding
): boolean {
  const current = left ?? LOCAL_EXECUTION_BINDING;
  if (current.kind !== right.kind) return false;
  if (current.kind === "local") return right.kind === "local";
  return (
    right.kind === "ssh" &&
    current.profileId === right.profileId &&
    current.profileRevision === right.profileRevision &&
    current.hostAlias === right.hostAlias &&
    current.remoteCwd === right.remoteCwd &&
    current.launcherProtocolVersion === right.launcherProtocolVersion
  );
}

function sameExecutionBinding(
  left: ExecutionBinding | undefined,
  right: ExecutionBinding
): boolean {
  if (!sameExecutionScope(left, right)) return false;
  const current = left ?? LOCAL_EXECUTION_BINDING;
  if (current.kind === "local") return true;
  return (
    right.kind === "ssh" &&
    current.expectedServerId === right.expectedServerId &&
    (current.remoteTaskId ?? null) === (right.remoteTaskId ?? null) &&
    (current.remoteTaskPending ?? false) === (right.remoteTaskPending ?? false)
  );
}

function cwdForBinding(
  binding: ExecutionBinding | undefined,
  localProjectRoot: string,
 ): string | undefined {
  return binding?.kind === "ssh" ? binding.remoteCwd : localProjectRoot || undefined;
}


/**
 * Canonical project key — forward slashes, no trailing slash. Mirrors
 * `projects::project_key` in Rust so both sides agree on what "same project" is.
 */
export function projectKey(root: string | null | undefined): string {
  return (root ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/* ── persistence backend: injected Tauri SQLite repository, or browser mock ── */

interface SessionDependencies {
  repository: SessionRepositoryPort;
  desktopFeatures: boolean;
  projectRoot: () => string | null;
}

let configuredDependencies: SessionDependencies | null = null;

function defaultDependencies(): SessionDependencies {
  return {
    repository: getPort("sessionRepository"),
    desktopFeatures: getBackendKind() === "desktop-tauri",
    projectRoot: () => useSessions.getState().projectRoot,
  };
}

function sessionDependencies(): SessionDependencies {
  return configuredDependencies ?? defaultDependencies();
}

export function configureSessionDependenciesForTests(
  dependencies: SessionDependencies | null
): void {
  configuredDependencies = dependencies;
}

export function configureSessionProjectRootResolver(
  projectRoot: () => string | null,
): void {
  configuredDependencies = {
    repository: getPort("sessionRepository"),
    desktopFeatures: getBackendKind() === "desktop-tauri",
    projectRoot,
  };
}

/**
 * Notified when the execution target changes, so the workspace can repoint.
 *
 * A seam rather than a direct call because `workspace.ts` already depends on this
 * module and importing it back would cycle. Same shape as
 * `configureChatRecovery`: registered once from `AppShell`, and a no-op until it
 * is, so tests and the preview do not need it.
 */
let targetSwitchListener: ((targetId: WorkspaceTargetId) => void) | null = null;

export function configureWorkspaceTargetSwitch(
  listener: (targetId: WorkspaceTargetId) => void,
): void {
  targetSwitchListener = listener;
}

export function resetWorkspaceTargetSwitchForTests(): void {
  targetSwitchListener = null;
}

/**
 * Announce the target a conversation now runs on.
 *
 * Called after the new binding is committed, never before: the workspace clears
 * tree and document state, so doing it early would blank the UI while a switch
 * could still fail and leave the old binding in place.
 */
function announceExecutionTarget(binding: ExecutionBinding): void {
  targetSwitchListener?.(workspaceTargetIdFor(binding));
}

async function backendList(
  projectRoot: string,
  binding: ExecutionBinding = LOCAL_EXECUTION_BINDING
): Promise<ChatSessionMeta[]> {
  const scope = { targetKey: executionTargetKey(binding), projectRoot: projectKey(projectRoot) };
  const rows = await sessionDependencies().repository.list(scope);
  return binding.kind === "ssh" ? rows.map(cleanCachedRemoteName) : rows;
}

/**
 * Read only the newest session's `sessionPath` for `projectRoot`, without
 * touching the store — used at app launch and on project switch (before
 * `connect`/`restart`) so pi can be spawned with `--session <path>` and resume
 * the full prior context in-process, instead of starting blank and trying to
 * catch up via a post-start `switch_session` RPC.
 * Returns "" when the project has no prior session, the newest one has no
 * pinned path yet, or in browser preview.
 */
export async function peekLatestSessionPath(projectRoot: string): Promise<string> {
  const list = await backendList(projectRoot);
  return list[0]?.sessionPath?.trim() ?? "";
}

async function backendLoad(meta: ChatSessionMeta): Promise<ChatMessage[]> {
  return sessionDependencies().repository.load(sessionScope(meta), meta.id);
}

async function backendSave(
  meta: ChatSessionMeta,
  messages: ChatMessage[],
  options?: { preserveUpdatedAt?: boolean }
) {
  await sessionDependencies().repository.save(sessionScope(meta), {
    ...meta,
    projectRoot: projectKey(meta.projectRoot),
    messages,
    preserveUpdatedAt: options?.preserveUpdatedAt ?? false,
  });
}

async function backendRename(meta: ChatSessionMeta, name: string) {
  await sessionDependencies().repository.rename(sessionScope(meta), meta.id, name);
}

async function backendDelete(meta: ChatSessionMeta) {
  await sessionDependencies().repository.delete(sessionScope(meta), meta.id);
}

async function backendListTrash(
  projectRoot: string,
  binding: ExecutionBinding
): Promise<TrashedSessionMeta[]> {
  const scope = { targetKey: executionTargetKey(binding), projectRoot: projectKey(projectRoot) };
  const rows = await sessionDependencies().repository.listTrash(scope);
  return binding.kind === "ssh" ? rows.map(cleanCachedRemoteName) : rows;
}

async function backendRestoreTrash(
  projectRoot: string,
  binding: ExecutionBinding,
  tombstoneId: number
): Promise<void> {
  const scope = { targetKey: executionTargetKey(binding), projectRoot: projectKey(projectRoot) };
  await sessionDependencies().repository.restoreTrash(scope, tombstoneId);
}

async function backendPurgeTrash(
  projectRoot: string,
  binding: ExecutionBinding,
  tombstoneId: number
): Promise<void> {
  const scope = { targetKey: executionTargetKey(binding), projectRoot: projectKey(projectRoot) };
  await sessionDependencies().repository.purgeTrash(scope, tombstoneId);
}


/* ── helpers ── */

const nowId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function createMeta(
  projectRoot: string,
  executionBinding: ExecutionBinding = LOCAL_EXECUTION_BINDING,
 ): ChatSessionMeta {
  const now = Date.now();
  return {
    id: nowId(),
    name: "",
    sessionPath: "",
    preview: "",
    projectRoot: projectKey(projectRoot),
    // A new conversation shares the host/cwd, never another task's journal.
    executionBinding: executionBinding.kind === "ssh"
      ? { ...executionBinding, remoteTaskId: null, remoteTaskPending: false }
      : executionBinding,
    createdAt: now,
    updatedAt: now,
  };
}

function deriveName(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user" && m.text.trim());
  return first ? first.text.trim().slice(0, 40) : "";
}

function derivePreview(messages: ChatMessage[]): string {
  const last = [...messages].reverse().find((m) => m.text.trim());
  return last ? last.text.trim().slice(0, 80) : "";
}

/* ── per-task runtime bookkeeping ── */

/** Tasks whose pi process has been started — their store holds live state. */
const liveTasks = new Set<string>();
/** Tasks whose chat store has an autosave subscription attached. */
const autosaved = new Set<string>();
/** Tasks currently repainting from the DB — autosave must not fire during load. */
const restoringTasks = new Set<string>();
/** Tasks whose chat messages changed since the last successful persistence write. */
const dirtyTasks = new Set<string>();
/** Avoid repeating the same warning on each autosave until a write succeeds. */
const imageSaveWarnings = new Set<string>();
/** Tasks whose `session` listener is registered for sessionPath re-sync. */
const syncListenerHooked = new Set<string>();
/** Tasks that pinned pi's sessionPath at least once (gates the warning toast). */
const sessionPathSynced = new Set<string>();
/** Tasks with a syncSessionPath call in flight — prevents stacked retry loops. */
const sessionPathSyncing = new Set<string>();
/** Tasks warned about a missing sessionPath (avoid spam). */
const sessionPathWarningFor = new Set<string>();
/** Debounced save timers, one per task. */
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Invalidates late native transcript responses after navigation/reset. */
let hydrationEpoch = 0;
/** One in-flight title request per conversation. */
const titleRequests = new Map<string, string>();
/** Failed requests keep the normal fallback; streaming updates must not retry them. */
const titleAttempts = new Set<string>();

/**
 * Retry delays for syncSessionPath when pi isn't ready to answer get_state yet
 * (session resume and extension load can both delay readiness). The initial call in
 * init()/switchProject()/startFresh() may hit this window.
 */
const SYNC_DELAYS_MS = [2_000, 5_000, 10_000];

/**
 * Persist a binding the remote lifecycle changed — a minted or replaced `remoteTaskId`.
 *
 * It has to survive a restart: reattaching means presenting the *same* id, and a lost one
 * would start a second pi over the same session file, which is the V1 defect the one-id
 * rule exists to prevent. No schema change is needed because the binding is already part
 * of the session record.
 */
async function persistExecutionBinding(taskId: string, binding: ExecutionBinding): Promise<void> {
  let updated: ChatSessionMeta | undefined;
  useSessions.setState((state) => ({
    ...(state.activeId === taskId ? { executionBinding: binding } : {}),
    sessions: state.sessions.map((session) => {
      if (session.id !== taskId || sameExecutionBinding(session.executionBinding, binding)) {
        return session;
      }
      updated = { ...session, executionBinding: binding, updatedAt: Date.now() };
      return updated;
    }),
  }));
  if (!updated) {
    const current = useSessions.getState().sessions.find((session) => session.id === taskId);
    if (!current) {
      throw new Error(`cannot persist execution binding for unknown session ${taskId}`);
    }
    return;
  }
  // This write is a detached-task protocol boundary, not a debounced UI save.
  await backendSave(updated, getChatStore(taskId).getState().messages);
}

/**
 * The cursor a reattach should resume from.
 *
 * Read off the live process port rather than stored separately: it is the only thing that
 * knows which sequences actually reached the chat pipeline. `undefined` means no attach
 * has run yet, so replay starts from the oldest retained record.
 */
function appliedSequenceFor(taskId: string, expectedRemoteTaskId?: string): number | undefined {
  const port = getPiClient(taskId).process as {
    appliedSequence?: number | null;
    remoteJournalTaskId?: string | null;
  };
  if (expectedRemoteTaskId && port.remoteJournalTaskId !== expectedRemoteTaskId) return undefined;
  const applied = port.appliedSequence;
  return typeof applied === "number" && applied > 0 ? applied : undefined;
}

/** Persist a task's session with the current chat transcript right now. */
async function flushSave(taskId?: string) {
  const id = taskId ?? useSessions.getState().activeId;
  if (!id) return;
  const timer = saveTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    saveTimers.delete(id);
  }
  // Merely viewing/switching a restored history item is read-only. The old
  // unconditional save stamped it as "updated now" and reordered the sidebar.
  if (!dirtyTasks.has(id)) return;
  const current = useSessions.getState().sessions.find((s) => s.id === id);
  if (!current) return;
  const messages = getChatStore(id).getState().messages;
  const meta: ChatSessionMeta = {
    ...current,
    name: current.name || deriveName(messages),
    preview: derivePreview(messages),
    updatedAt: current.remoteMetadataVersion ? current.updatedAt : Date.now(),
  };
  if (meta.name !== current.name) setSessionTitle(id, meta.name);
  useSessions.setState((s) => ({
    sessions: s.sessions
      .map((x) => (x.id === meta.id ? meta : x))
      .sort((a, b) => b.updatedAt - a.updatedAt),
  }));
  try {
    await backendSave(meta, messages, { preserveUpdatedAt: !!current.remoteMetadataVersion });
    if (getChatStore(id).getState().messages === messages) {
      dirtyTasks.delete(id);
      imageSaveWarnings.delete(id);
    }
  } catch {
    // Unlike Pi turns, direct images have no native JSONL fallback.
    if (dirtyTasks.has(id) && !imageSaveWarnings.has(id) && messages.some((m) => m.imageGeneration)) {
      imageSaveWarnings.add(id);
      useExtUi.getState().pushToast(t("agent.drawPersistenceFailed"), "warning", 10_000, id);
    }
  }
}

function scheduleSave(taskId: string) {
  dirtyTasks.add(taskId);
  const timer = saveTimers.get(taskId);
  if (timer) clearTimeout(timer);
  saveTimers.set(
    taskId,
    setTimeout(() => {
      saveTimers.delete(taskId);
      void flushSave(taskId);
    }, 800)
  );
}

/**
 * Generate the initial display name outside the primary Pi conversation.
 *
 * The request is deliberately best effort: a failed or stale result leaves the
 * existing first-message fallback intact and must never affect a user prompt.
 */
async function generateInitialTitle(taskId: string, messages: ChatMessage[]) {
  const dependencies = sessionDependencies();
  if (!dependencies.desktopFeatures) return;
  const { activeId, sessions } = useSessions.getState();
  if (!activeId || titleAttempts.has(taskId)) return;
  const session = sessions.find((item) => item.id === taskId);
  if (!session) return;
  // V1 does not start a second local Pi process for remote conversations.
  if (session.executionBinding?.kind === "ssh") return;

  const userMessages = messages.filter((message) => message.role === "user" && message.text.trim());
  if (userMessages.length !== 1) return;
  const firstMessage = userMessages[0];
  // Drawing must never start a chat completion, including for a title.
  if (firstMessage.imageGeneration) return;
  titleAttempts.add(taskId);
  titleRequests.set(taskId, firstMessage.id);

  try {
    const model = getCurrentPiModel(taskId);
    const input: GenerateTitleInput = {
      prompt: firstMessage.text,
      provider: model?.provider ?? null,
      modelId: model?.id ?? null,
      cwd: dependencies.projectRoot(),
    };
    const title = await dependencies.repository.generateTitle(input);
    const normalized = title.trim();
    if (!normalized) return;

    const current = useSessions.getState();
    const target = current.sessions.find((item) => item.id === taskId);
    // A late title must never rename another conversation or replace a name
    // the user entered while the model request was running.
    if (current.activeId !== taskId || !target || titleRequests.get(taskId) !== firstMessage.id) return;
    const fallback = deriveName(messages);
    if (target.name && target.name !== fallback) return;
    await current.renameSession(taskId, normalized);
  } catch {
    // Title generation is optional; the normal first-message fallback remains.
  } finally {
    if (titleRequests.get(taskId) === firstMessage.id) titleRequests.delete(taskId);
  }
}

/**
 * Persist a session right now. Exported for callers that are about to tear down
 * the pi process / swap projects and must not lose the transcript.
 */
export function flushActiveSession(): Promise<void> {
  return flushSave();
}

/**
 * Ask pi for its current session file path for a task and pin it on the record.
 *
 * Without one of these, sessionPath stays empty in SQLite and the next app
 * launch spawns pi without `--session` — the agent loses all prior context
 * while the UI still shows history (the "AI forgot" symptom).
 *
 * This must run again every time pi announces a session, not just once per task:
 * pi moves to a **new session file** whenever it starts without `--session`, and
 * on `fork`/`clone`. A pin that never follows leaves SQLite pointing at a file
 * pi no longer writes to, and the next launch resumes that stale file. Worse,
 * pi's `--session <path>` creates a fresh session *at that path* when the file
 * is missing or empty — truncating it — so a stale pin can also destroy a
 * transcript. Re-pinning on every announcement is what keeps the row honest.
 */
async function syncSessionPath(taskId: string): Promise<void> {
  if (!sessionDependencies().desktopFeatures) return;
  // Retries sleep for seconds; a second caller arriving meanwhile (connect +
  // `session` event both fire) must not start a competing loop.
  if (sessionPathSyncing.has(taskId)) return;
  sessionPathSyncing.add(taskId);
  try {
    let lastFailure = "";
    for (let attempt = 0; attempt <= SYNC_DELAYS_MS.length; attempt++) {
      const result = await readCurrentPiSessionPath(taskId);
      const path = result.path;
      const authoritySessionId = result.authoritySessionId;
      lastFailure = result.failure;

      if (path && useSessions.getState().activeId) {
        sessionPathSynced.add(taskId);
        sessionPathWarningFor.delete(taskId);
        const current = useSessions
          .getState()
          .sessions.find((x) => x.id === taskId);
        // Unchanged is the common case (a plain resume reuses the same file) —
        // skip the write rather than churning SQLite on every announcement.
        if (
          !current ||
          (current.sessionPath === path && current.authoritySessionId === authoritySessionId)
        ) return;
        useSessions.setState((s) => ({
          sessions: s.sessions.map((x) =>
            x.id === taskId
              ? {
                  ...x,
                  sessionPath: path,
                  authoritySessionId,
                  source: "native",
                  remoteMetadataVersion: x.authoritySessionId === authoritySessionId ? x.remoteMetadataVersion : undefined,
                  remoteCatalogName: x.authoritySessionId === authoritySessionId ? x.remoteCatalogName : undefined,
                  remoteServerId: x.executionBinding?.kind === "ssh" && authoritySessionId
                    ? useSessions.getState().remoteServerId ?? undefined
                    : undefined,
                }
              : x
          ),
        }));
        const meta = useSessions
          .getState()
          .sessions.find((x) => x.id === taskId);
        if (meta) {
          await backendSave(meta, getChatStore(taskId).getState().messages, {
            preserveUpdatedAt: true,
          });
        }
        if (meta?.remoteServerId) void useSessions.getState().refreshRemoteHistory(true);
        return; // success
      }
      // Nothing yet — pi may still be booting. Retry.
      if (attempt < SYNC_DELAYS_MS.length) {
        await new Promise((r) => setTimeout(r, SYNC_DELAYS_MS[attempt]));
      } else {
        console.warn(
          "[syncSessionPath] failed after retries — no sessionFile/sessionId from get_state. " +
            `Next launch will start pi without --session.${lastFailure ? ` ${lastFailure}` : ""}`,
        );
        if (!sessionPathSynced.has(taskId) && !sessionPathWarningFor.has(taskId)) {
          sessionPathWarningFor.add(taskId);
          useExtUi.getState().pushToast(t("session.noPath"), "warning", 8000);
        }
      }
    }
  } finally {
    sessionPathSyncing.delete(taskId);
    // If the user navigated away while the initial session-path sync was in
    // flight, reclaim the now-idle history process as soon as that sync settles.
    if (useSessions.getState().activeId !== taskId) releaseIdleTask(taskId);
  }
}

/**
 * Rebuild a task's folded plan from a restored transcript.
 *
 * The live plan is folded from `todo` calls as they stream in (agent-bridge), so a
 * session restored from history would otherwise show no plan at all — the calls
 * that built it are in the transcript, but they already happened. Replaying them
 * is the same fold, run over the whole branch at once; `args` survive the round
 * trip (see session-transcript's assistantParts).
 */
function restorePlan(taskId: string, messages: ChatMessage[]): void {
  usePlan.getState().replace(
    taskId,
    foldPlan(messages.flatMap((message) => message.tools ?? [])),
  );
}

/** Legacy direct images predate remote generation, so an absent target means local only. */
function scopedImageTurns(cached: ChatMessage[], binding?: ExecutionBinding): ChatMessage[] {
  const target = piManagementTargetKey(binding, null);
  return cached.filter(({ imageGeneration }) => !imageGeneration ||
    (imageGeneration.targetKey ?? "local:") === target);
}

// load() also clears active prompts, queues and streaming state. An outstanding
// history read may finish after a new turn has already started AND completed.
function canRestore(taskId: string, before: ChatMessage[]): boolean {
  const chat = getChatStore(taskId).getState();
  return chat.messages === before && !chat.streaming && !chat.waiting &&
    !chat.generatingImage && !chat.compacting;
}

/** Repaint a task's chat from a stored transcript without tripping the autosave. */
async function repaint(taskId: string): Promise<Error | null> {
  try {
    const meta = useSessions.getState().sessions.find((session) => session.id === taskId);
    if (!meta) throw new Error(`Session ${taskId} is not in the active scope`);
    const chat = getChatStore(taskId);
    const before = chat.getState().messages;
    if (!canRestore(taskId, before)) return null;
    const cached = await backendLoad(meta);
    // Do not suppress autosave during the read, or replace a turn that completed in the meantime.
    const current = useSessions.getState();
    if (current.activeId !== taskId || !canRestore(taskId, before) ||
        !sameExecutionScope(meta.executionBinding, current.executionBinding)) return null;
    const messages = preserveTranscriptRowKeys(scopedImageTurns(cached, current.executionBinding), before);
    restoringTasks.add(taskId);
    try {
      chat.getState().load(messages);
      restorePlan(taskId, messages);
      if (meta.executionBinding?.kind === "ssh") recoverRemoteTitle(taskId, messages);
    } finally {
      restoringTasks.delete(taskId);
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function restoredTranscript(native: ChatMessage[], cached: ChatMessage[], binding?: ExecutionBinding) {
  return preserveTranscriptRowKeys(withImageTurns(native, cached, binding), cached);
}

/** Direct images are stored only in the desktop cache. Pi can split a single
 * turn into many entries, so interleave by user turn instead of message index. */
function withImageTurns(native: ChatMessage[], cached: ChatMessage[], binding?: ExecutionBinding): ChatMessage[] {
  if (!cached.some((m) => m.imageGeneration)) return native;
  const merged: ChatMessage[] = [];
  let offset = 0;
  let pendingUsers = 0;
  for (const message of scopedImageTurns(cached, binding)) {
    if (!message.imageGeneration) {
      if (message.role === "user") pendingUsers++;
      continue;
    }
    while (offset < native.length) {
      if (native[offset].role === "user") {
        if (!pendingUsers) break;
        pendingUsers--;
      }
      merged.push(native[offset++]);
    }
    merged.push(message);
  }
  return restoreDrawingPrompts(merged.concat(native.slice(offset)), piManagementTargetKey(binding, null));
}

/**
 * Hydrate a local native conversation straight from Pi's JSONL before starting
 * its RPC process. History becomes visible immediately; the Pi process can then
 * boot in the background only for continuing the conversation.
 */
async function hydrateNativeFile(meta: ChatSessionMeta, epoch: number): Promise<boolean> {
  if (
    !sessionDependencies().desktopFeatures ||
    (meta.executionBinding?.kind ?? "local") !== "local" ||
    !meta.sessionPath.trim()
  ) {
    return false;
  }

  try {
    const before = getChatStore(meta.id).getState().messages;
    const raw = await sessionDependencies().repository.readNativeTranscript(
      sessionScope(meta),
      meta.sessionPath
    );
    if (!raw) return false;
    const state = useSessions.getState();
    if (epoch !== hydrationEpoch || state.activeId !== meta.id) return true;
    if (!canRestore(meta.id, before)) return true;
    const messages = restoredTranscript(sessionEntriesToChatMessages(nativeSnapshotFromJsonl(raw)), before);

    restoringTasks.add(meta.id);
    try {
      getChatStore(meta.id).getState().load(messages);
      restorePlan(meta.id, messages);
    } finally {
      restoringTasks.delete(meta.id);
    }

    const current = useSessions.getState().sessions.find((session) => session.id === meta.id);
    if (!current) return true;
    const refreshed: ChatSessionMeta = {
      ...current,
      name: current.name || deriveName(messages),
      preview: derivePreview(messages) || current.preview,
      // Viewing/restoring history is not a new conversation update. Preserve
      // its position in the sidebar instead of moving every clicked row to top.
      updatedAt: current.updatedAt,
    };
    useSessions.setState((sessionsState) => ({
      sessions: sessionsState.sessions.map((session) =>
        session.id === meta.id ? refreshed : session
      ),
    }));
    await backendSave(refreshed, messages, { preserveUpdatedAt: true });
    return true;
  } catch (error) {
    console.warn("[sessions] direct native transcript hydration failed; falling back to Pi RPC", error);
    return false;
  }
}

function showRemoteHistoryError(error: unknown): void {
  const code = errorText(error);
  const detail = code === "remoteSessionsTargetChanged" ? t("session.remoteHostChanged")
    : code === "remoteSessionsUnavailable" ? t("session.remoteHistoryUnavailable")
    : code === "sessionConflict" || code === "remoteSessionProcessUnknown" ? t("session.remoteProcessConflict")
    : code === "sessionNotFound" || code === "remoteSessionTaskEnded" || code === "sessionIdentityChanged" ? t("session.remoteContextUnavailable")
    : code;
  useExtUi.getState().pushToast(t("session.remoteHistoryError", { error: detail }), "warning", 7000);
}

function remoteSessionRequest(
  session: ChatSessionMeta | TrashedSessionMeta,
  operation: "activate" | "read" | "trash" | "rename" | "restore",
  name?: string,
) {
  const binding = session.executionBinding;
  if (binding?.kind !== "ssh" || !session.remoteServerId || !session.authoritySessionId) return;
  const scope = {
    cwd: binding.remoteCwd,
    sessionId: session.authoritySessionId,
    expectedServerId: session.remoteServerId,
  };
  if (operation === "activate" || operation === "read") {
    return requestRemoteSessions(binding, { ...scope, operation });
  }
  const expectedMetadataVersion = session.remoteMetadataVersion;
  if (!expectedMetadataVersion) throw new Error(t("session.remoteHistoryReadOnly"));
  return requestRemoteSessions(binding, operation === "rename"
    ? { ...scope, operation, name: name ?? "", expectedMetadataVersion }
    : { ...scope, operation, expectedMetadataVersion });
}

function recoverRemoteTitle(id: string, messages: ChatMessage[]): void {
  const state = useSessions.getState();
  const current = state.sessions.find((row) => row.id === id);
  if (!current || current.name || current.executionBinding?.kind !== "ssh") return;
  const name = deriveName(messages);
  if (!name) return;
  setSessionTitle(id, name);
  useSessions.setState({ sessions: state.sessions.map((row) => row === current ? { ...row, name } : row) });
}

async function openRemoteHistory(meta: ChatSessionMeta): Promise<void> {
  const store = useSessions.getState();
  const previousId = store.activeId;
  const epoch = ++hydrationEpoch;
  await flushSave();
  if (epoch !== hydrationEpoch) return;
  if (previousId !== meta.id) releaseIdleTask(previousId);
  if (!useSessions.getState().sessions.some((session) => session.id === meta.id)) return;
  const binding = meta.executionBinding;
  if (binding?.kind !== "ssh") return;
  useSessions.setState({ activeId: meta.id, executionBinding: binding });
  setActiveTaskId(meta.id);
  const current = () => epoch === hydrationEpoch && useSessions.getState().activeId === meta.id;
  let cacheError: Error | null = null;
  if (getChatStore(meta.id).getState().messages.length === 0) {
    cacheError = await repaint(meta.id);
    if (!current()) return;
  }

  async function loadArchivedTranscript(): Promise<void> {
    // Fetch an on-disk snapshot before connecting. At runtime Pi still supplies
    // the authoritative active branch, including formats this client cannot parse.
    try {
      const before = getChatStore(meta.id).getState().messages;
      const snapshot = await remoteSessionRequest(meta, "read");
      if (!current()) return;
      if (snapshot?.serverId === meta.remoteServerId && snapshot?.session?.id === meta.authoritySessionId && snapshot?.transcript) {
        if (!canRestore(meta.id, before)) return;
        const native = sessionEntriesToChatMessages(nativeSnapshotFromJsonl(snapshot.transcript));
        if (native.length > 0) {
          const messages = restoredTranscript(native, before, binding);
          restoringTasks.add(meta.id);
          try {
            getChatStore(meta.id).getState().load(messages);
            restorePlan(meta.id, messages);
            recoverRemoteTitle(meta.id, messages);
          } finally {
            restoringTasks.delete(meta.id);
          }
        }
      }
    } catch {
      // A large, actively appended, or older transcript can still load via RPC.
    }
  }

  try {
    const activation = await remoteSessionRequest(meta, "activate")?.catch(async (error) => {
      // A launcher-managed writer can block resuming while the file remains readable.
      if (errorText(error) === "sessionConflict" && current() &&
          !getChatStore(meta.id).getState().streaming) {
        await loadArchivedTranscript();
      }
      throw error;
    });
    if (!current()) return;
    if (activation?.serverId !== meta.remoteServerId ||
        activation?.session?.id !== meta.authoritySessionId ||
        activation?.session?.trashed) {
      throw new Error(t("session.remoteHostChanged"));
    }
    const activationSession = activation?.session;
    const taskId = activationSession?.taskId;
    const resumePath = activation?.resumePath;
    if (!activationSession || (!taskId && !resumePath)) throw new Error(t("session.remoteContextUnavailable"));

    const resumeCursor = taskId ? appliedSequenceFor(meta.id, taskId) : undefined;
    // Reusing the journal cursor is only safe with the matching in-memory
    // projection. A durable transcript snapshot does not contain partial output.
    if (resumeCursor === undefined) {
      await loadArchivedTranscript();
      if (!current()) return;
    }

    const executionBinding: ExecutionBinding = {
      ...binding,
      remoteTaskId: taskId ?? null,
      remoteTaskPending: false,
    };
    const latest = useSessions.getState().sessions.find((row) => row.id === meta.id);
    if (!latest) return;
    const updated = { ...latest, sessionPath: resumePath ?? "", executionBinding };
    useSessions.setState((state) => ({
      executionBinding,
      sessions: state.sessions.map((session) => session.id === meta.id ? updated : session),
    }));
    await backendSave(updated, getChatStore(meta.id).getState().messages, { preserveUpdatedAt: true });
    if (!current()) return;
    await ensureTaskStarted(meta.id, {
      cwd: binding.remoteCwd,
      resumePath,
      executionBinding,
      // Without a known path a vanished task cannot safely recreate its context.
      requireExistingRemoteTask: !!taskId && !resumePath,
      expectedNativeSessionId: activationSession.id,
    });
    if (!current()) return;
    if (!liveTasks.has(meta.id)) {
      const lastError = getPiStore(meta.id).getState().lastError;
      if (lastError) showRemoteHistoryError(lastError);
      return;
    }
    if (activationSession.busy || getChatStore(meta.id).getState().streaming) {
      // During replay/streaming, replacing the chat would clear the active
      // assistant bubble and the composer state. Refresh after the turn settles.
      const chat = getChatStore(meta.id);
      let refreshed = false;
      const refresh = () => {
        if (refreshed) return;
        refreshed = true;
        unsubscribe();
        if (current()) void hydrateNativeTranscript(updated, epoch, cacheError);
      };
      const unsubscribe = chat.subscribe((next, previous) => {
        if (!previous.streaming || next.streaming) return;
        refresh();
      });
      void getPiClient(meta.id).request<{ isStreaming?: boolean }>({ type: "get_state" }).then((response) => {
        if (response.success && response.data?.isStreaming === false && !chat.getState().streaming) {
          refresh();
        }
      }).catch(() => undefined);
      return;
    }
    if (!getChatStore(meta.id).getState().streaming) await hydrateNativeTranscript(updated, epoch, cacheError);
  } catch (error) {
    if (current()) showRemoteHistoryError(errorText(error) === "sessionNotFound"
      ? t("session.remoteHistoryMissing")
      : error);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Replace the display/cache projection from Pi's authoritative active branch.
 * A late response is discarded after any navigation. Cache corruption is only
 * surfaced when native recovery also fails, because a successful refresh repairs it.
 */
async function hydrateNativeTranscript(
  meta: ChatSessionMeta,
  epoch: number,
  cacheError: Error | null
): Promise<void> {
  try {
    const cachedMessages = getChatStore(meta.id).getState().messages;
    const response = await getPiClient(meta.id).request<PiEntriesSnapshot>({ type: "get_entries" });
    if (!response.success || !response.data) {
      throw new Error(response.error || "Pi returned no session entries");
    }
    if (epoch !== hydrationEpoch || useSessions.getState().activeId !== meta.id ||
        !canRestore(meta.id, cachedMessages)) return;
    const nativeMessages = sessionEntriesToChatMessages(response.data);
    if (nativeMessages.length === 0 && cachedMessages.length > 0) {
      // A remote empty branch is not authoritative enough to erase a cached transcript.
      console.warn(
        `[sessions] refusing empty remote transcript for ${meta.id}; keeping ${cachedMessages.length} cached messages`,
      );
      return;
    }
    const messages = restoredTranscript(nativeMessages, cachedMessages, meta.executionBinding);
    restoringTasks.add(meta.id);
    try {
      getChatStore(meta.id).getState().load(messages);
      restorePlan(meta.id, messages);
    } finally {
      restoringTasks.delete(meta.id);
    }

    const current = useSessions.getState().sessions.find((session) => session.id === meta.id);
    if (!current) return;
    const refreshed: ChatSessionMeta = {
      ...current,
      name: current.name || deriveName(messages),
      preview: derivePreview(messages),
      updatedAt: current.updatedAt,
    };
    if (refreshed.name !== current.name) setSessionTitle(meta.id, refreshed.name);
    useSessions.setState((sessionsState) => ({
      sessions: sessionsState.sessions.map((session) =>
        session.id === meta.id ? refreshed : session
      ),
    }));
    await backendSave(refreshed, messages, { preserveUpdatedAt: true });
  } catch (error) {
    if (epoch !== hydrationEpoch || useSessions.getState().activeId !== meta.id) return;
    if (cacheError) {
      useExtUi.getState().pushToast(
        t("session.cacheAndNativeRestoreFailed", { error: errorText(error).slice(0, 240) }),
        "error",
        10_000
      );
    } else if ((meta.executionBinding?.kind ?? "local") === "local") {
      useExtUi.getState().pushToast(
        t("session.nativeRefreshFailed", { error: errorText(error).slice(0, 240) }),
        "warning",
        8_000
      );
    }
  }
}

/** Attach autosave + title generation to a task's chat store (once per task). */
function hookAutosave(taskId: string) {
  if (autosaved.has(taskId)) return;
  autosaved.add(taskId);
  getChatStore(taskId).subscribe((s, prev) => {
    if (restoringTasks.has(taskId) || s.messages === prev.messages) return;
    scheduleSave(taskId);
    void generateInitialTitle(taskId, s.messages);
  });
}

/**
 * Bring a task's pi process up: init its chat store, attach autosave, and spawn
 * its own `pi --mode rpc` process (resuming `resumePath` when available).
 * Idempotent — a task whose process is already running is left untouched.
 */
async function ensureTaskStarted(
  taskId: string,
  opts: {
    cwd?: string;
    resumePath?: string;
    executionBinding?: ExecutionBinding;
    requireExistingRemoteTask?: boolean;
    expectedNativeSessionId?: string;
  }
): Promise<void> {
  const chat = getChatStore(taskId);
  if (!chat.getState().initialized) chat.getState().init();
  hookAutosave(taskId);

  // Detached start is write-ahead: both the pending id and the host acknowledgement
  // are durably saved before the process port is allowed to attach.
  let binding = opts.executionBinding;
  let attachAfter: number | undefined;
  if (binding !== undefined && binding.kind === "ssh") {
    const prepared = await prepareRemoteBinding(
      binding,
      (next) => persistExecutionBinding(taskId, next),
      undefined,
      undefined,
      opts.resumePath,
      opts.requireExistingRemoteTask,
      opts.expectedNativeSessionId,
    );
    const completed = prepared.binding;
    binding = completed;
    // A replaced task is a different journal, so a cursor from the old one would resume
    // at a sequence that means something else entirely. Start from the beginning of the
    // new one instead.
    attachAfter = prepared.taskReplaced || completed.kind !== "ssh" || !completed.remoteTaskId
      ? undefined
      : appliedSequenceFor(taskId, completed.remoteTaskId);
  }

  const pi = getPiStore(taskId, binding);
  if (pi.getState().status === "disconnected") {
    await pi.getState().connect({
      cwd: opts.cwd,
      resumePath: opts.resumePath,
      executionBinding: binding,
      attachAfter,
      expectedNativeSessionId: opts.expectedNativeSessionId,
    });
  }

  if (pi.getState().status === "disconnected") return;

  liveTasks.add(taskId);

  // Current RPC sends no session header. Re-pin after successful session changes.
  if (!syncListenerHooked.has(taskId)) {
    syncListenerHooked.add(taskId);
    getPiClient(taskId).on("session", () => {
      void syncSessionPath(taskId);
    });
    const client = getPiClient(taskId);
    client.on("response", (e) => {
      if (e.type !== "response" || !e.success || !["fork", "clone", "new_session", "switch_session"].includes(e.command)) return;
      if ((e.data as { cancelled?: boolean } | undefined)?.cancelled) return;
      void syncSessionPath(taskId);
    });
    client.on("session_info_changed", (e) => {
      if (e.type !== "session_info_changed" || typeof e.name !== "string" || !e.name.trim()) return;
      const name = e.name.trim();
      setSessionTitle(taskId, name);
      useSessions.setState((s) => ({ sessions: s.sessions.map((x) => x.id === taskId ? { ...x, name } : x) }));
    });
  }
  void syncSessionPath(taskId);
}

/**
 * Reclaim a history task once the user leaves it, but never kill actual
 * background work. A `running` task keeps its Pi process and continues to stream;
 * idle/failed history tasks can be recreated from their pinned JSONL on demand.
 */
function releaseIdleTask(taskId: string | null | undefined): void {
  if (!taskId || !liveTasks.has(taskId)) return;
  // Manual compaction keeps the RPC process busy even when no agent turn is streaming.
  const chat = getChatStore(taskId).getState();
  if (chat.generatingImage || chat.compacting) return;
  if (sessionPathSyncing.has(taskId)) return;
  // A failed flush must not discard the only copy of unsaved messages.
  if (dirtyTasks.has(taskId)) return;
  const status = getPiStore(taskId).getState().status;
  if (status === "running" || status === "connecting") return;

  disposePiClient(taskId);
  clearChatStore(taskId);
  autosaved.delete(taskId);
  clearPiStore(taskId);
  liveTasks.delete(taskId);
  syncListenerHooked.delete(taskId);
  sessionPathSynced.delete(taskId);
  sessionPathWarningFor.delete(taskId);
}

function disposeSessionTask(id: string): void {
  // The deleted conversation's process is no longer needed.
  disposePiClient(id);
  clearChatStore(id);
  clearPiStore(id);
  liveTasks.delete(id);
  autosaved.delete(id);
  restoringTasks.delete(id);
  dirtyTasks.delete(id);
  imageSaveWarnings.delete(id);
  syncListenerHooked.delete(id);
  sessionPathSynced.delete(id);
  sessionPathSyncing.delete(id);
  sessionPathWarningFor.delete(id);
  const timer = saveTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    saveTimers.delete(id);
  }
}

/** Tear down every task process and store (switching projects). */
function resetTaskRegistry(): void {
  hydrationEpoch += 1;
  invalidateRemoteRefresh();
  ++catalogScope;
  disposeAllPiClients();
  liveTasks.clear();
  autosaved.clear();
  restoringTasks.clear();
  dirtyTasks.clear();
  imageSaveWarnings.clear();
  syncListenerHooked.clear();
  sessionPathSynced.clear();
  sessionPathSyncing.clear();
  sessionPathWarningFor.clear();
  for (const timer of saveTimers.values()) clearTimeout(timer);
  saveTimers.clear();
  clearChatStores();
  clearPiStores();
}

// Only use a local path or a freshly created fork here. Cached SSH entries
// still go through the remote catalog and its identity checks in switchSession.
async function resumeSession(id: string): Promise<void> {
  const { getState: get, setState: set } = useSessions;
  const needsRecovery = id === get().activeId && getChatStore(id).getState().messages.length === 0;
  if (id === get().activeId && !needsRecovery) return;
  const previousId = get().activeId;
  await flushSave();
  releaseIdleTask(previousId);
  const meta = get().sessions.find((s) => s.id === id);
  const executionBinding = meta?.executionBinding ?? LOCAL_EXECUTION_BINDING;
  set({ activeId: id, executionBinding });
  setActiveTaskId(id);

  const sessionPath = meta?.sessionPath ?? "";

  if (!liveTasks.has(id) && !sessionPath) {
    // No session path was ever persisted for this conversation — pi cannot
    // resume prior context. Start the task fresh and tell the user explicitly.
    useExtUi.getState().pushToast(t("session.contextLost"), "warning", 8000);
  }
  const shouldHydrate = !liveTasks.has(id) || needsRecovery;
  const epoch = ++hydrationEpoch;
  let cacheError: Error | null = null;
  let nativeLoaded = false;
  if (shouldHydrate) {
    cacheError = await repaint(id);
    if (meta) nativeLoaded = await hydrateNativeFile(meta, epoch);
  }

  const localRoot = sessionDependencies().projectRoot() ?? get().projectRoot;
  await ensureTaskStarted(id, {
    cwd: cwdForBinding(executionBinding, localRoot),
    resumePath: sessionPath || undefined,
    executionBinding,
  });
  if (meta && shouldHydrate && !nativeLoaded) {
    await hydrateNativeTranscript(meta, epoch, cacheError);
  }
}

/** Begin an empty conversation in `projectRoot` as its own new task/process. */
async function startFresh(projectRoot: string): Promise<void> {
  const meta = createMeta(projectRoot, useSessions.getState().executionBinding);
  setActiveTaskId(meta.id);
  setSessionTitle(meta.id, "");
  useSessions.setState((s) => ({
    sessions: [meta, ...s.sessions],
    activeId: meta.id,
  }));
  // Establish the session row before detached write-ahead binding updates begin.
  await backendSave(meta, []);
  await ensureTaskStarted(meta.id, {
    cwd: cwdForBinding(meta.executionBinding, projectRoot),
    executionBinding: meta.executionBinding,
  });
}

// A catalog belongs to one server account and workspace. A delayed sync must
// never overwrite a newer mutation or a different target's history.
let catalogScope = 0;
let catalogEpoch = 0;
let pendingRefresh: Promise<void> | undefined;
let nextRemoteTombstoneId = -1;

function remoteTrashRows(
  records: RemoteSessionSummary[],
  state: SessionsStore,
  binding: ExecutionBinding,
  serverId: string,
): TrashedSessionMeta[] {
  const existing = new Map(state.trashedSessions.filter((row) => row.tombstoneId < 0).map((row) => [row.sessionId, row]));
  const remote = records.filter((row) => row.trashed).map((row) => {
    const prior = existing.get(row.id);
    return {
      ...row,
      name: remoteSessionName(row),
      tombstoneId: prior?.remoteServerId === serverId ? prior.tombstoneId : nextRemoteTombstoneId--,
      sessionId: row.id,
      authoritySessionId: row.id,
      sessionPath: "",
      projectRoot: state.projectRoot,
      executionBinding: binding,
      targetKey: executionTargetKey(binding),
      deletedAt: row.deletedAt ?? row.updatedAt,
      remoteServerId: serverId,
      remoteMetadataVersion: row.metadataVersion,
    };
  });
  return [...remote, ...state.trashedSessions.filter((row) => row.tombstoneId >= 0)];
}

function applyRemoteCatalog(
  records: RemoteSessionSummary[],
  serverId: string,
  cached: ChatSessionMeta[],
): void {
  const state = useSessions.getState();
  if (state.executionBinding.kind !== "ssh") return;
  const binding = { ...state.executionBinding, expectedServerId: serverId };
  const previous = new Map(cached.map((row) => [row.id, row]));
  const sessions = mergeRemoteHistory(cached, records, serverId, state.projectRoot, binding)
    .map((row) => {
      const old = previous.get(row.id);
      if (!old || !liveTasks.has(row.id)) return row;
      return { ...row, executionBinding: old.executionBinding, sessionPath: old.sessionPath };
    });
  // A newly started process can exist before Pi writes its first JSONL record.
  // A bounded server list also must not evict a locally active conversation.
  const visible = new Set(sessions.map((row) => row.id));
  const trashed = new Set(records.filter((row) => row.trashed).map((row) => row.id));
  for (const old of cached) {
    if (visible.has(old.id) || (!liveTasks.has(old.id) && old.id !== state.activeId)) continue;
    if (old.authoritySessionId && trashed.has(old.authoritySessionId)) continue;
    if (old.remoteServerId && old.remoteServerId !== serverId) continue;
    sessions.push(old);
  }
  const active = sessions.find((row) => row.id === state.activeId);
  for (const old of cached) {
    if (old.id !== state.activeId && liveTasks.has(old.id) && old.authoritySessionId && trashed.has(old.authoritySessionId)) {
      disposeSessionTask(old.id);
    }
  }
  useSessions.setState({
    sessions,
    remoteRecords: records,
    remoteServerId: serverId,
    remoteHistoryUnavailable: false,
    executionBinding: active?.executionBinding ?? binding,
    trashedSessions: remoteTrashRows(records, state, binding, serverId),
    trashLoaded: true,
    activeId: active?.id ?? null,
  });
      if (!active && state.activeId) {
    ++hydrationEpoch;
    disposeSessionTask(state.activeId);
    setActiveTaskId(null);
  }
  sessions.forEach((row) => setSessionTitle(row.id, row.name));
}

function invalidateRemoteRefresh(): void {
  ++catalogEpoch;
  pendingRefresh = undefined;
}

async function refreshRemoteCatalog(silent: boolean): Promise<void> {
  const state = useSessions.getState();
  const binding = state.executionBinding;
  if (binding.kind !== "ssh" || !state.remoteServerId) return;
  const epoch = catalogEpoch;
  try {
    const snapshot = await fetchRemoteHistory(binding, state.remoteServerId, state.remoteRecords);
    const current = useSessions.getState();
    if (epoch !== catalogEpoch || current.projectRoot !== state.projectRoot ||
        !sameExecutionScope(current.executionBinding, binding) || current.remoteServerId !== state.remoteServerId) return;
    if (!snapshot || snapshot.serverId !== state.remoteServerId) throw new Error("remoteSessionsTargetChanged");
    const previous = state.remoteRecords;
    if (snapshot.incremental && previous &&
        snapshot.records.length === previous.length &&
        snapshot.records.every((row, index) => row === previous[index])) return;
    applyRemoteCatalog(snapshot.records, snapshot.serverId, current.sessions);
  } catch (error) {
    if (epoch !== catalogEpoch) return;
    if (!silent) showRemoteHistoryError(error);
    throw error;
  }
}

async function recycleMissingRemoteCopy(target: ChatSessionMeta): Promise<boolean> {
  const binding = target.executionBinding;
  const generation = catalogScope;
  const isListed = (state: SessionsStore) =>
    state.remoteRecords?.some((row) => row.id === target.authoritySessionId);
  if (binding?.kind !== "ssh" || !target.authoritySessionId ||
      binding.expectedServerId !== target.remoteServerId || isListed(useSessions.getState())) return false;

  const verifyCurrent = () => {
    const state = useSessions.getState();
    const row = state.sessions.find((item) => item.id === target.id);
    if (generation !== catalogScope || state.projectRoot !== target.projectRoot ||
        state.remoteServerId !== target.remoteServerId ||
        !sameExecutionScope(binding, state.executionBinding) ||
        !row || row.authoritySessionId !== target.authoritySessionId ||
        !sameExecutionBinding(row.executionBinding, binding)) throw new Error("remoteSessionsTargetChanged");
    if (liveTasks.has(target.id) || binding.remoteTaskPending || row.remoteBusy) throw new Error("sessionConflict");
    return !isListed(state);
  };

  if (!verifyCurrent()) return false;
  // The catalog is capped. Resolve the exact ID on the pinned server before
  // recycling the cache. Activate is a lookup and also sees attachable tasks.
  try {
    const reply = await remoteSessionRequest(target, "activate");
    if (!reply) throw new Error("remoteSessionsInvalidReply");
    return false;
  } catch (error) {
    if (errorText(error) !== "sessionNotFound") throw error;
  }
  await flushSave(target.id);
  if (!verifyCurrent()) return false;
  if (dirtyTasks.has(target.id)) throw new Error(t("session.remoteCacheSaveFailed"));
  // The SSH-scoped desktop repository recycles the cache row only.
  await backendDelete(target);
  return true;
}

async function loadCachedTrash(projectRoot: string, binding: ExecutionBinding): Promise<void> {
  const generation = catalogScope;
  const local = await backendListTrash(projectRoot, binding);
  useSessions.setState((state) => {
    if (generation !== catalogScope || state.projectRoot !== projectRoot ||
        !sameExecutionScope(binding, state.executionBinding)) return state;
    return {
      trashedSessions: [...state.trashedSessions.filter((row) => row.tombstoneId < 0), ...local],
      trashLoaded: true,
    };
  });
}

async function mutateRemoteHistory(
  target: ChatSessionMeta | TrashedSessionMeta,
  operation: "rename" | "trash" | "restore",
  name?: string,
): Promise<void> {
  const generation = catalogScope;
  const stillCurrent = () => {
    const current = useSessions.getState();
    return generation === catalogScope && current.projectRoot === target.projectRoot &&
      current.remoteServerId === target.remoteServerId &&
      sameExecutionScope(target.executionBinding, current.executionBinding);
  };
  if (!stillCurrent()) throw new Error("remoteSessionsTargetChanged");
  // A fresh session, a local copy and a legacy list can all lack a write
  // version. Never replace an existing version: it guards against stale edits.
  if (!target.remoteMetadataVersion) {
    const epoch = catalogEpoch;
    const expectedName = "deletedAt" in target ? target.name : target.remoteCatalogName ?? target.name;
    await refreshRemoteCatalog(true);
    if (!stillCurrent()) throw new Error("remoteSessionsTargetChanged");
    const row = useSessions.getState().remoteRecords?.find((item) => item.id === target.authoritySessionId);
    if (!row) throw new Error(t("session.remoteHistoryCachedOnly"));
    if (epoch !== catalogEpoch || !!row.trashed !== (operation === "restore") ||
        remoteSessionName(row) !== expectedName || ("deletedAt" in target && (row.deletedAt ?? row.updatedAt) !== target.deletedAt)) {
      throw new Error(t("session.remoteMetadataConflict"));
    }
    if (!row.metadataVersion) throw new Error(t("session.remoteHistoryReadOnly"));
    target = { ...target, remoteMetadataVersion: row.metadataVersion };
  }
  try {
    const reply = await remoteSessionRequest(target, operation, name);
    if (!stillCurrent()) throw new Error("remoteSessionsTargetChanged");
    if (!reply || reply.serverId !== target.remoteServerId || !reply.session ||
        reply.session.id !== target.authoritySessionId || !reply.session.metadataVersion) {
      throw new Error("remoteSessionsInvalidReply");
    }
    invalidateRemoteRefresh();
    const state = useSessions.getState();
    const updated = reply.session;
    const original = state.remoteRecords?.find((row) => row.id === updated.id);
    if (!original || (original.metadataVersion !== target.remoteMetadataVersion &&
        original.metadataVersion !== updated.metadataVersion)) {
      // Another refresh or write won the race with this acknowledgement.
      throw new Error("sessionMetadataConflict");
    }
    const records = (state.remoteRecords ?? []).map((row) => row.id === updated.id ? updated : row);
    if (operation === "trash") {
      // The existing delete path owns the active task teardown and selection.
      useSessions.setState({
        remoteRecords: records,
        trashedSessions: remoteTrashRows(records, state, state.executionBinding, reply.serverId),
      });
    } else {
      applyRemoteCatalog(records, reply.serverId, state.sessions);
    }
    if (operation !== "trash") void state.refreshRemoteHistory(true);
  } catch (error) {
    if (!stillCurrent()) throw new Error("remoteSessionsTargetChanged");
    invalidateRemoteRefresh();
    await useSessions.getState().refreshRemoteHistory(true);
    if (errorText(error) === "sessionMetadataConflict") throw new Error(t("session.remoteMetadataConflict"));
    throw error;
  }
}

/* ── store ── */

export const useSessions = create<SessionsStore>((set, get) => ({
  sessions: [],
  trashedSessions: [],
  trashLoaded: false,
  remoteServerId: null,
  remoteHistoryUnavailable: false,
  remoteRecords: undefined,
  activeId: null,
  initialized: false,
  projectRoot: "",
  executionBinding: LOCAL_EXECUTION_BINDING,
  setExecutionBinding: (executionBinding) => set({ executionBinding }),
  refreshRemoteHistory: async (silent = false) => {
    if (!pendingRefresh) {
      const refresh = refreshRemoteCatalog(silent);
      pendingRefresh = refresh;
      void refresh.finally(() => {
        if (pendingRefresh === refresh) pendingRefresh = undefined;
      }).catch(() => undefined);
    }
    await pendingRefresh.catch(() => undefined);
  },
  switchExecutionTarget: async (executionBinding, localProjectRoot) => {
    const scope = executionScopeKey(executionBinding, localProjectRoot);
    const active = get().sessions.find((session) => session.id === get().activeId);
    if (get().initialized && get().projectRoot === scope && sameExecutionScope(active?.executionBinding, executionBinding)
        && (executionBinding.kind !== "ssh" || !executionBinding.expectedServerId ||
          executionBinding.expectedServerId === get().remoteServerId)
        && !get().remoteHistoryUnavailable &&
        (executionBinding.kind === "local" || getPiStore(active?.id ?? "").getState().status !== "disconnected")) {
      set({ executionBinding: active?.executionBinding ?? executionBinding });
      // Still announce: this early return also covers the first switch onto a
      // target whose scope already matches, and the workspace may not have been
      // pointed at it yet. `retarget` is a no-op when nothing changed.
      announceExecutionTarget(executionBinding);
      return;
    }

    // For SSH targets, auto-upgrade the launcher before switching
    if (executionBinding.kind === "ssh") {
      try {
        const { getPort } = await import("../backend/composition/container");
        const upgradeResult = await getPort("remoteProfiles").autoUpgradeLauncher(executionBinding.profileId);
        if (upgradeResult.outcome === "upgraded") {
          console.log(`[sessions] auto-upgraded launcher on ${upgradeResult.host} from rev ${upgradeResult.previousRevision} to ${upgradeResult.currentRevision}`);
        }
      } catch (error) {
        // Auto-upgrade failure should not block target switch
        console.warn("[sessions] auto-upgrade attempt failed:", error);
      }
    }

    await flushSave();
    resetTaskRegistry();
    set({
      initialized: true,
      projectRoot: scope,
      sessions: [],
      trashedSessions: [],
      trashLoaded: false,
      remoteServerId: null,
      remoteHistoryUnavailable: false,
      remoteRecords: undefined,
      activeId: null,
      executionBinding,
    });
    // The tree and open documents belong to the previous host and cannot be
    // reinterpreted against this one — same path, different file. Before this
    // existed, switching to an SSH target left the local project on screen with
    // nothing marking it as stale.
    announceExecutionTarget(executionBinding);

    const epoch = catalogEpoch;
    const cached = await backendList(scope, executionBinding);
    if (epoch !== catalogEpoch) return;
    let sessions = cached;
    let remoteServerId: string | null = null;
    if (executionBinding.kind === "ssh") {
      try {
        const snapshot = await fetchRemoteHistory(executionBinding, executionBinding.expectedServerId, undefined);
        if (epoch !== catalogEpoch) return;
        if (snapshot) {
          remoteServerId = snapshot.serverId;
          applyRemoteCatalog(snapshot.records, remoteServerId, cached);
          sessions = get().sessions;
        }
      } catch (error) {
        if (epoch !== catalogEpoch) return;
        if (!remoteHistoryUnsupported(error)) {
          // Keep the selected target available, including its local history. A
          // failed remote query is neither an empty workspace nor permission to start.
          set({
            sessions: cached.filter((session) => sameExecutionScope(session.executionBinding, executionBinding)),
            remoteHistoryUnavailable: true,
          });
          showRemoteHistoryError(error);
          return;
        }
        showRemoteHistoryError(t("session.remoteHistoryUpgrade"));
        if (executionBinding.expectedServerId) {
          set({ sessions: cached.filter((row) => row.executionBinding?.kind === "ssh" &&
            row.executionBinding.expectedServerId === executionBinding.expectedServerId), remoteHistoryUnavailable: true });
          return;
        }
      }
    }
    if (!remoteServerId) set({ sessions });
    sessions.forEach((session) => setSessionTitle(session.id, session.name));
    const discovered = new Set(get().remoteRecords?.filter((row) => !row.trashed).map((row) => row.id));
    const compatible = sessions.find((session) => session.remoteServerId === remoteServerId && session.remoteBusy)
      ?? sessions.find((session) => remoteServerId
        ? session.remoteServerId === remoteServerId && discovered.has(session.authoritySessionId ?? "")
        : sameExecutionScope(session.executionBinding, executionBinding));
    if (compatible?.remoteServerId) {
      await get().switchSession(compatible.id);
      return;
    }
    if (compatible) {
      set({ activeId: compatible.id });
      setActiveTaskId(compatible.id);
      const epoch = ++hydrationEpoch;
      const cacheError = await repaint(compatible.id);
      const nativeLoaded = await hydrateNativeFile(compatible, epoch);
      await ensureTaskStarted(compatible.id, {
        cwd: executionBinding.kind === "ssh" ? executionBinding.remoteCwd : localProjectRoot || undefined,
        resumePath: compatible.sessionPath || undefined,
        executionBinding: compatible.executionBinding,
      });
      if (!nativeLoaded) await hydrateNativeTranscript(compatible, epoch, cacheError);
      return;
    }

    if (remoteServerId && sessions.length > 0) {
      await get().switchSession(sessions[0].id);
      return;
    }
    if (!remoteServerId && sessions.length > 0 && executionBinding.kind === "ssh") {
      useExtUi.getState().pushToast(t("session.remoteProfileChanged"), "warning", 8000);
    }
    await startFresh(scope);
  },

  init: async (projectRoot) => {
    if (get().initialized) return;
    const key = projectKey(projectRoot);
    set({ initialized: true, projectRoot: key });

    const sessions = await backendList(key);
    set({ sessions });
    sessions.forEach((s) => setSessionTitle(s.id, s.name));
    // Background-completion notifications use this to focus their conversation.
    setFocusSessionHandler((id) => {
      void useSessions.getState().switchSession(id);
    });

    const latest = sessions[0];
    if (latest) {
      set({ activeId: latest.id, executionBinding: latest.executionBinding ?? LOCAL_EXECUTION_BINDING });
      setActiveTaskId(latest.id);
      // Refresh-restore: repaint the newest conversation and spawn its process
      // with --session so the agent loop has the full prior context.
      const epoch = ++hydrationEpoch;
      const cacheError = await repaint(latest.id);
      const nativeLoaded = await hydrateNativeFile(latest, epoch);
      await ensureTaskStarted(latest.id, {
        cwd: cwdForBinding(latest.executionBinding, key),
        resumePath: latest.sessionPath || undefined,
        executionBinding: latest.executionBinding,
      });
      if (!nativeLoaded) await hydrateNativeTranscript(latest, epoch, cacheError);
    } else {
      await startFresh(key);
    }

    // best-effort flush on refresh/close (localStorage path is synchronous)
    window.addEventListener("beforeunload", () => void flushSave());
  },

  switchProject: async (projectRoot) => {
    const key = projectKey(projectRoot);
    if (get().initialized && key === get().projectRoot) return;
    await flushSave(); // persist the outgoing project's transcripts first

    // A different cwd means every old-project process must go — their session
    // files live under the previous project root.
    resetTaskRegistry();
    set({
      initialized: true,
      projectRoot: key,
      sessions: [],
      trashedSessions: [],
      trashLoaded: false,
      activeId: null,
    });
    setActiveTaskId(getActiveTaskId() || DEFAULT_TASK_ID);

    const sessions = await backendList(key, get().executionBinding);
    set({ sessions });
    sessions.forEach((s) => setSessionTitle(s.id, s.name));

    const latest = sessions[0];
    if (latest) {
      set({ activeId: latest.id, executionBinding: latest.executionBinding ?? LOCAL_EXECUTION_BINDING });
      setActiveTaskId(latest.id);
      const epoch = ++hydrationEpoch;
      const cacheError = await repaint(latest.id);
      const nativeLoaded = await hydrateNativeFile(latest, epoch);
      await ensureTaskStarted(latest.id, {
        cwd: cwdForBinding(latest.executionBinding, key),
        resumePath: latest.sessionPath || undefined,
        executionBinding: latest.executionBinding,
      });
      if (!nativeLoaded) await hydrateNativeTranscript(latest, epoch, cacheError);
    } else {
      await startFresh(key);
    }
  },

  newSession: async () => {
    const { activeId, sessions, projectRoot } = get();
    const active = sessions.find((s) => s.id === activeId);
    // reuse an untouched session instead of stacking empty ones
    if (active && getChatStore(active.id).getState().messages.length === 0 &&
        !active.remoteServerId && getPiStore(active.id).getState().status !== "disconnected") return;
    await flushSave();
    releaseIdleTask(activeId);
    await startFresh(projectRoot);
  },

  openWeixinFork: async ({ projectRoot, executionBinding, sessionPath }, name, activateWorkspace) => {
    const scope = executionScopeKey(executionBinding, projectRoot);
    const meta = {
      ...createMeta(scope, executionBinding),
      name,
      sessionPath,
    };
    await flushSave();
    // Keep the fork in desktop history even when the Pi connection needs a retry.
    await backendSave(meta, []);
    const current = get();
    if (current.initialized && current.projectRoot === scope &&
      sameExecutionScope(current.executionBinding, executionBinding)) {
      set({ sessions: [meta, ...current.sessions] });
    } else {
      const sessions = await backendList(scope, executionBinding);
      resetTaskRegistry();
      set({
        initialized: true,
        projectRoot: scope,
        sessions: [meta, ...sessions.filter((session) => session.id !== meta.id)],
        remoteServerId: null,
        remoteHistoryUnavailable: false,
        remoteRecords: undefined,
        trashedSessions: [],
        trashLoaded: false,
        activeId: null,
        executionBinding,
      });
      sessions.forEach((session) => setSessionTitle(session.id, session.name));
      announceExecutionTarget(executionBinding);
    }
    setSessionTitle(meta.id, name);
    activateWorkspace();
    // This copy was just created by the backend and has no catalog row yet.
    await resumeSession(meta.id);
  },

  switchSession: async (id) => {
    const candidate = get().sessions.find((session) => session.id === id);
    if (!candidate) return;
    if (candidate.remoteServerId &&
        !get().remoteRecords?.some((record) => record.id === candidate.authoritySessionId && record.trashed) &&
        (!liveTasks.has(id) || getPiStore(id).getState().status === "disconnected")) {
      liveTasks.delete(id);
      await openRemoteHistory(candidate);
      return;
    }
    if (candidate.executionBinding?.kind === "ssh" &&
        (get().remoteServerId || get().remoteHistoryUnavailable) && !liveTasks.has(id)) {
      await flushSave();
      if (get().activeId !== id) releaseIdleTask(get().activeId);
      const binding = get().executionBinding;
      set({
        activeId: id,
        executionBinding: binding.kind === "ssh"
          ? { ...binding, remoteTaskId: null, remoteTaskPending: false }
          : binding,
      });
      setActiveTaskId(id);
      ++hydrationEpoch;
      await repaint(id);
      showRemoteHistoryError(t("session.remoteHistoryCachedOnly"));
      return;
    }
    await resumeSession(id);
  },

  renameSession: async (id, name, expected) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const target = get().sessions.find((session) => session.id === id);
    if (!target) return;
    if (expected?.remoteServerId && !target.remoteServerId) return;
    if (target.remoteServerId) {
      const original = expected ?? target;
      if (original.id !== id || original.remoteServerId !== target.remoteServerId ||
          original.authoritySessionId !== target.authoritySessionId) return;
      try {
        await mutateRemoteHistory(original, "rename", trimmed);
      } catch (error) {
        showRemoteHistoryError(error);
      }
      return;
    }
    setSessionTitle(id, trimmed);
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, name: trimmed } : x)),
    }));
    try {
      await backendRename(target, trimmed);
    } catch {
      // keep the optimistic rename — it will persist with the next save
    }
    if (id === get().activeId && sessionDependencies().desktopFeatures && !target.remoteServerId) {
      // Keep Pi's own session picker in sync with the desktop-side history.
      void syncPiSessionName(id, trimmed);
    }
  },

  deleteSession: async (id) => {
    const target = get().sessions.find((x) => x.id === id);
    if (!target) return;
    const generation = catalogScope;
    let recycledLocally = !target.remoteServerId;
    try {
      if (target.remoteServerId) {
        recycledLocally = await recycleMissingRemoteCopy(target);
        if (!recycledLocally) await mutateRemoteHistory(target, "trash");
        if (get().projectRoot !== target.projectRoot || get().remoteServerId !== target.remoteServerId) return;
      } else {
        await backendDelete(target);
      }
    } catch (error) {
      if (target.remoteServerId) showRemoteHistoryError(error);
      return; // deletion failed — keep the row rather than lying about it
    }
    if (generation !== catalogScope || get().projectRoot !== target.projectRoot) return;
    const wasActive = get().activeId === id;
    if (wasActive) ++hydrationEpoch;
    set((s) => ({
      sessions: s.sessions.filter((x) => x.id !== id),
      ...(wasActive ? { activeId: null } : {}),
    }));
    disposeSessionTask(id);
    if (get().trashLoaded && recycledLocally) {
      try {
        await loadCachedTrash(target.projectRoot, target.executionBinding ?? LOCAL_EXECUTION_BINDING);
      } catch {
        // The conversation is already safely recycled; a stale trash badge can
        // refresh the next time the recycle bin opens.
      }
    }

    if (generation !== catalogScope || get().projectRoot !== target.projectRoot) return;
    if (!recycledLocally) void get().refreshRemoteHistory(true);
    if (!wasActive || get().activeId) return;

    const next = get().sessions[0];
    if (next?.remoteServerId || (next && get().remoteServerId)) {
      await get().switchSession(next.id);
      return;
    }
    if (next) {
      const meta = get().sessions.find((session) => session.id === next.id);
      const executionBinding = meta?.executionBinding ?? LOCAL_EXECUTION_BINDING;
      set({ activeId: next.id, executionBinding });
      setActiveTaskId(next.id);
      const shouldHydrate = !liveTasks.has(next.id);
      const epoch = ++hydrationEpoch;
      let cacheError: Error | null = null;
      let nativeLoaded = false;
      if (shouldHydrate) {
        cacheError = await repaint(next.id);
        if (meta) nativeLoaded = await hydrateNativeFile(meta, epoch);
      }
      const localRoot = sessionDependencies().projectRoot() ?? get().projectRoot;
      await ensureTaskStarted(next.id, {
        cwd: cwdForBinding(executionBinding, localRoot),
        resumePath: meta?.sessionPath || undefined,
        executionBinding,
      });
      if (meta && shouldHydrate && !nativeLoaded) {
        await hydrateNativeTranscript(meta, epoch, cacheError);
      }
    } else {
      await startFresh(get().projectRoot);
    }
  },

  loadTrash: async () => {
    const { projectRoot, executionBinding, remoteServerId } = get();
    const loads = [loadCachedTrash(projectRoot, executionBinding)];
    if (executionBinding.kind === "ssh" && remoteServerId) {
      loads.push(get().refreshRemoteHistory());
    }
    await Promise.all(loads);
  },

  restoreTrashedSession: async (tombstoneId, expected) => {
    const { projectRoot, executionBinding, remoteServerId } = get();
    const target = get().trashedSessions.find((session) => session.tombstoneId === tombstoneId);
    if (expected?.remoteServerId || tombstoneId < 0) {
      if (!target?.remoteServerId || target.remoteServerId !== remoteServerId ||
          (expected && (expected.sessionId !== target.sessionId ||
            expected.remoteMetadataVersion !== target.remoteMetadataVersion))) {
        throw new Error(t("session.remoteMetadataConflict"));
      }
      await mutateRemoteHistory(target, "restore");
      return;
    }
    if (!target || (expected && expected.sessionId !== target.sessionId)) return;
    const generation = catalogScope;
    await backendRestoreTrash(projectRoot, executionBinding, tombstoneId);
    const [sessions, trashedSessions] = await Promise.all([
      backendList(projectRoot, executionBinding),
      backendListTrash(projectRoot, executionBinding),
    ]);
    const current = get();
    if (generation !== catalogScope || current.projectRoot !== projectRoot ||
        current.remoteServerId !== remoteServerId ||
        !sameExecutionScope(executionBinding, current.executionBinding)) return;
    if (remoteServerId) {
      const restored = sessions.find((row) => row.id === target.sessionId);
      set({ trashedSessions: [...current.trashedSessions.filter((row) => row.tombstoneId < 0), ...trashedSessions] });
      if (restored && current.remoteRecords && !current.sessions.some((row) => row.id === restored.id)) {
        applyRemoteCatalog(current.remoteRecords, remoteServerId, [...current.sessions, restored]);
      }
      return;
    }
    sessions.forEach((session) => setSessionTitle(session.id, session.name));
    set({ sessions, trashedSessions, trashLoaded: true });
  },

  purgeTrashedSession: async (tombstoneId) => {
    const { projectRoot, executionBinding } = get();
    if (tombstoneId < 0) return;
    const generation = catalogScope;
    await backendPurgeTrash(projectRoot, executionBinding, tombstoneId);
    if (generation !== catalogScope) return;
    set((state) => ({
      trashedSessions: state.trashedSessions.filter(
        (session) => session.tombstoneId !== tombstoneId
      ),
      trashLoaded: true,
    }));
  },

  emptyTrash: async () => {
    const { projectRoot, executionBinding, trashedSessions } = get();
    if (get().remoteServerId || trashedSessions.some((row) => row.remoteServerId)) return;
    for (const session of [...trashedSessions]) {
      await backendPurgeTrash(projectRoot, executionBinding, session.tombstoneId);
    }
    set({ trashedSessions: [], trashLoaded: true });
  },
}));

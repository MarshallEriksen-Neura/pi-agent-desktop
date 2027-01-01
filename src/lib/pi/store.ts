"use client";

import { create } from "zustand";
import type { StoreApi, UseBoundStore } from "zustand";
import { getPiClient } from "./client";
import type { PiModel, PiState, ThinkingLevel } from "./protocol";
import { useExtUi } from "./ext-ui";
import { t } from "../i18n";
import { piRequestErrorText } from "./request-error";
import { getBackendKind } from "../backend/composition/container";
import { getActiveTaskId, useTaskContext } from "./task-context";
import { DEFAULT_TASK_ID } from "../backend/ports/pi-process";
import type { ExecutionBinding } from "../backend/ports/execution-target";
import { getChatRecoveryTarget } from "../orchestration/chat-recovery";
import { ensureThinkingDefaults } from "./auto-thinking";

// Re-export so `usePiSettings` resolves whether imported from here or from
// "@/lib/pi/settings" — guards against stale bundler graphs.
export { usePiSettings } from "./settings";

export type PiStatus = "disconnected" | "connecting" | "ready" | "running";

export interface PiCommandInfo {
  name: string;
  description?: string;
  source?: string; // "extension:<name>" for extension-provided commands
}

interface SessionStats {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

interface PiStore {
  stats?: SessionStats;
  status: PiStatus;
  mock: boolean;
  models: PiModel[];
  currentModel: PiModel | null;
  thinkingLevel: ThinkingLevel;
  availableThinkingLevels: ThinkingLevel[];
  thinkingLevelsModelKey: string | null;
  thinkingLevelsStatus: "idle" | "loading" | "ready" | "error";
  thinkingLevelsError: string | null;
  commands: PiCommandInfo[];
  /** Error from the latest get_available_models request only. */
  modelsError: string | null;
  lastError: string | null;
  detachReason?: "taskExited" | "caughtUp" | "taskGone";

  connect: (opts?: {
    cwd?: string;
    resumePath?: string;
    expectedNativeSessionId?: string;
    executionBinding?: ExecutionBinding;
    /** Detached remote only: resume the journal after this sequence. */
    attachAfter?: number;
  }) => Promise<void>;
  /** Stop pi and reconnect — used when the working directory changes. */
  restart: (
    cwd?: string,
    resumePath?: string,
    executionBinding?: ExecutionBinding,
  ) => Promise<void>;
  refresh: () => Promise<void>;
  setModel: (m: PiModel) => Promise<void>;
  setThinking: (level: ThinkingLevel) => Promise<void>;
  cycleModel: () => Promise<void>;
}

export type PiStoreApi = UseBoundStore<StoreApi<PiStore>>;

export const THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function isThinkingLevel(v: unknown): v is ThinkingLevel {
  return typeof v === "string" && (THINKING_LEVELS as string[]).includes(v);
}

function thinkingModelKey(model: Pick<PiModel, "provider" | "id"> | null | undefined): string | null {
  return model ? `${model.provider}/${model.id}` : null;
}

/**
 * Startup requests get a long leash: pi spawned with `--session <path>` loads the
 * whole prior transcript before it serves RPC, and extensions must finish
 * registering before `get_commands` can answer. The 15s default was short enough
 * that a resumed session timed out and left the composer with no models.
 */
const REFRESH_TIMEOUT_MS = 60_000;

/** bounded catch-up polling while the model list is still empty */
const RETRY_DELAYS_MS = [1_000, 3_000, 8_000, 20_000];

function isMockBackend() {
  return getBackendKind() === "browser-preview";
}

function surfaceSettingFailure(key: string, error: string) {
  useExtUi.getState().pushToast(t(key, { error }), "error", 6000);
}

/**
 * Per-task pi connection state. Each task owns its own pi process, so status,
 * model list and thinking level are tracked independently per conversation.
 */
export function createPiStore(taskId: string, executionBinding?: ExecutionBinding) {
  const client = getPiClient(taskId, executionBinding);
  let sessionHooked = false;
  let activityHooked = false;
  let remoteTaskConnected = false;
  let modelChangeSeq = 0;
  let thinkingChangeSeq = 0;
  let controlChangeSeq = 0;
  let thinkingSnapshotSeq = 0;
  let controlQueue: Promise<void> = Promise.resolve();
  // Session changes invalidate queued writes and pending reads from the old session.
  let sessionRevision = 0;
  let levelRevision = 0;
  let pendingControl: number | null = null;

  const invalidateSession = () => {
    ++sessionRevision;
    ++controlChangeSeq;
    ++thinkingSnapshotSeq;
    pendingControl = null;
  };

  return create<PiStore>()((set, get) => {
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let statsRevision = 0;
    const refreshStats = async () => {
      const revision = ++statsRevision;
      try {
        const { data, success } = await client.request<SessionStats>({ type: "get_session_stats" }, 5000);
        if (revision === statsRevision && success && Number.isFinite(data?.tokens?.total) && Number.isFinite(data?.cost)) {
          set({ stats: data });
        }
      } catch { /* Stats are optional on older hosts. */ }
    };

    const enqueueControl = <T,>(operation: () => Promise<T>): Promise<T> => {
      const request = controlQueue.then(operation);
      controlQueue = request.then(
        () => undefined,
        () => undefined
      );
      return request;
    };

    const refreshThinkingSnapshot = async (expectedModel?: {
      provider: string;
      id: string;
    }): Promise<void> => {
      const snapshotSeq = ++thinkingSnapshotSeq;
      const levelAtStart = levelRevision;
      const [levels, state] = await Promise.allSettled([
        client.request<{ levels: ThinkingLevel[] }>(
          { type: "get_available_thinking_levels" },
          REFRESH_TIMEOUT_MS
        ),
        client.request<PiState>({ type: "get_state" }, REFRESH_TIMEOUT_MS),
      ]);
      if (snapshotSeq !== thinkingSnapshotSeq) return;

      const patch: Partial<PiStore> = {};
      if (state.status !== "fulfilled" || !state.value.success) {
        patch.thinkingLevelsStatus = "error";
        patch.thinkingLevelsError = state.status === "rejected"
          ? state.reason instanceof Error ? state.reason.message : String(state.reason)
          : state.value.error ?? "get_state failed";
        set(patch);
        return;
      }

      const piState = state.value.data;
      const actualModel = piState?.model ?? null;
      if (
        expectedModel &&
        (actualModel?.provider !== expectedModel.provider || actualModel.id !== expectedModel.id)
      ) {
        // Pi may have changed models outside this UI while the command was in flight.
        // Reconcile to its actual model instead of leaving the optimistic snapshot loading.
        return refreshThinkingSnapshot();
      }

      patch.currentModel = actualModel;
      if (levelAtStart === levelRevision && isThinkingLevel(piState?.thinkingLevel)) {
        patch.thinkingLevel = piState.thinkingLevel;
      }

      const actualModelKey = thinkingModelKey(actualModel);
      if (levels.status === "fulfilled" && levels.value.success) {
        patch.availableThinkingLevels = levels.value.data?.levels ?? [];
        patch.thinkingLevelsModelKey = actualModelKey;
        patch.thinkingLevelsStatus = "ready";
        patch.thinkingLevelsError = null;
      } else {
        if (get().thinkingLevelsModelKey !== actualModelKey) {
          patch.availableThinkingLevels = [];
        }
        patch.thinkingLevelsModelKey = actualModelKey;
        patch.thinkingLevelsStatus = "error";
        patch.thinkingLevelsError =
          levels.status === "rejected"
            ? levels.reason instanceof Error
              ? levels.reason.message
              : String(levels.reason)
            : levels.value.error ?? "get_available_thinking_levels failed";
      }

      set(patch);
    };
    /**
     * Keep asking for the model list while it is still empty. A single refresh at
     * connect time is not enough: a slow pi boot (session resume or extension load)
     * can outlast it, and nothing else ever retried — so the composer
     * stayed modelless until the user restarted pi by hand.
     */
    const scheduleRetry = (attempt: number) => {
      if (attempt >= RETRY_DELAYS_MS.length) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        const s = get();
        if (s.status === "disconnected") return; // gone; restart() will re-arm
        if (s.models.length > 0) return; // pi answered — nothing to catch up on
        void s.refresh().then(() => {
          if (get().models.length === 0) scheduleRetry(attempt + 1);
        });
      }, RETRY_DELAYS_MS[attempt]);
    };

    let refreshSeq = 0;
    const refresh = async (startup: boolean) => {
      const session = sessionRevision;
      const seq = ++refreshSeq;
      const current = () => session === sessionRevision && seq === refreshSeq;
      const snapshotSeq = pendingControl === null ? ++thinkingSnapshotSeq : null;
      const levelAtStart = levelRevision;
      const canApplyState = () => current() && snapshotSeq === thinkingSnapshotSeq;
      const read = async <T,>(type: "get_state" | "get_available_models" | "get_commands" | "get_available_thinking_levels") => {
        try {
          const reply = await client.request<T>({ type }, REFRESH_TIMEOUT_MS);
          if (reply.success) return { data: reply.data, error: null };
          return { error: type + ": " + (reply.error ?? "failed") };
        } catch (error) {
          return { error: type + ": " + (error instanceof Error ? error.message : String(error)) };
        }
      };

      // Publish the active model as soon as Pi answers, even when extensions
      // are still registering commands or loading model capabilities.
      const state = read<PiState>("get_state").then(({ data, error }) => {
        if (canApplyState()) {
          if (error) {
            if (get().thinkingLevelsStatus !== "ready") {
              set({ thinkingLevelsStatus: "error", thinkingLevelsError: error });
            }
          } else {
            const model = data?.model ?? null;
            const key = thinkingModelKey(model);
            const patch: Partial<PiStore> = { currentModel: model };
            if (levelAtStart === levelRevision && isThinkingLevel(data?.thinkingLevel)) {
              patch.thinkingLevel = data.thinkingLevel;
            }
            if (get().thinkingLevelsModelKey !== key) {
              patch.availableThinkingLevels = [];
              patch.thinkingLevelsModelKey = key;
              patch.thinkingLevelsStatus = "loading";
              patch.thinkingLevelsError = null;
            }
            set(patch);
          }
        }
        return error;
      });
      const models = read<{ models: PiModel[] }>("get_available_models").then(({ data, error }) => {
        if (current()) set({ ...(data?.models ? { models: data.models } : {}), modelsError: error });
      });
      const levels = read<{ levels: ThinkingLevel[] }>("get_available_thinking_levels");
      const commands = read<{ commands: PiCommandInfo[] }>("get_commands").then(({ data, error }) => {
        if (current() && !error) set({ commands: data?.commands ?? [] });
        return error;
      });
      const capabilities = Promise.all([state, levels]).then(([stateError, { data, error }]) => {
        if (!stateError && canApplyState()) {
          set({
            ...(!error ? { availableThinkingLevels: data?.levels ?? [] } : {}),
            thinkingLevelsStatus: error ? "error" : "ready",
            thinkingLevelsError: error,
          });
        }
        return error;
      });
      const details = Promise.all([state, commands, capabilities]).then((results) => {
        if (canApplyState()) set({ lastError: results.filter(Boolean).join(" · ") || null });
      });
      // Explicit refresh callers await the complete snapshot. Startup can pin
      // the session and recover its transcript while optional reads finish.
      await Promise.all([state, models, startup ? undefined : details]);
    };

    return {
      status: "disconnected",
      mock: isMockBackend(),
      models: [],
      currentModel: null,
      thinkingLevel: "medium",
      availableThinkingLevels: [],
      thinkingLevelsModelKey: null,
      thinkingLevelsStatus: "idle",
      thinkingLevelsError: null,
      commands: [],
      modelsError: null,
      lastError: null,

      connect: async (opts) => {
        if (get().status !== "disconnected") return;
        const binding = opts?.executionBinding ?? executionBinding;
        remoteTaskConnected = binding?.kind === "ssh" && !!binding.remoteTaskId;
        set({ status: "connecting", modelsError: null, lastError: null, detachReason: undefined });
        try {
          // Older transports and the browser preview may send a header. Current
          // Pi RPC uses the explicit post-start get_state request below.
          if (!sessionHooked) {
            sessionHooked = true;
            client.on("session", () => void get().refresh());
          }

          // Detached attach can replay synchronously during start.
          if (!activityHooked) {
            activityHooked = true;
            client.on("agent_start", () => set({ status: "running" }));
            client.on("extension_ui_request", (event) => {
              if (event.type === "extension_ui_request" && event.method === "notify" &&
                  (event.message === "pi-desktop:vision-rejected" || event.message === "pi-desktop:vision-unavailable")) {
                void refreshThinkingSnapshot();
              }
            });
            client.on("agent_settled", () => {
              set({ status: "ready" });
              void refreshStats();
            });
            client.on("compaction_end", () => void refreshStats());
            client.on("response", (e) => {
              if (e.type === "response" && e.success && ["new_session", "clone", "fork", "switch_session"].includes(e.command)) {
                if ((e.data as { cancelled?: boolean } | undefined)?.cancelled) return;
                invalidateSession();
                set({ stats: undefined, availableThinkingLevels: [], thinkingLevelsStatus: "loading" });
                void get().refresh();
                void refreshStats();
              }
            });
            client.on("thinking_level_changed", (e) => {
              if (e.type === "thinking_level_changed" && isThinkingLevel(e.level)) {
                ++levelRevision;
                set({ thinkingLevel: e.level });
              }
            });
            client.onExit((_code, exit) => {
              invalidateSession();
              statsRevision++;
              set({ stats: undefined });
              if (remoteTaskConnected) set({ status: "disconnected", detachReason: exit.detachReason });
            });
          }

          await client.start({
            cwd: opts?.cwd,
            resumePath: opts?.resumePath,
            expectedNativeSessionId: opts?.expectedNativeSessionId,
            executionBinding: opts?.executionBinding,
            attachAfter: opts?.attachAfter,
          });
          if (binding?.kind === "ssh" && !binding.remoteTaskId) {
            // SSH startup must not wait for a second connection to inspect settings.
            // Pi may already have read models.json when a background patch lands.
            const session = sessionRevision;
            void ensureThinkingDefaults(binding).then(async (changed) => {
              if (!changed) return;
              const { usePiManagement } = await import("./management");
              if (session === sessionRevision && get().status !== "disconnected") {
                usePiManagement.setState(({ dirtyTasks }) => ({ dirtyTasks: { ...dirtyTasks, [taskId]: true } }));
              }
            }).catch(() => console.warn("Could not refresh remote thinking defaults."));
          }
          if (get().status !== "disconnected") {
            set((state) => ({
              status: state.status === "connecting" ? "ready" : state.status,
              mock: isMockBackend(),
            }));
          }
          await refresh(true);
          void refreshStats();
          scheduleRetry(0); // catch up if pi was still booting
        } catch (e) {
          set({
            status: "disconnected",
            modelsError: e instanceof Error ? e.message : String(e),
            lastError: e instanceof Error ? e.message : String(e),
          });
        }
      },

      restart: async (cwd, resumePath, executionBinding) => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        // Callers that restart pi *in place* (settings applied, CLI updated)
        // only pass a cwd. Without a resume path pi boots blank and opens a new
        // session file, so the conversation on screen silently loses its context
        // mid-flight. Fall back to this task's own pinned session.
        const recoveryTarget = getChatRecoveryTarget(taskId);
        const resume =
          resumePath?.trim() || recoveryTarget?.resumePath || undefined;
        invalidateSession();
        try {
          await client.stop();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          set({ status: "disconnected", lastError: detail });
          throw error;
        }
        set({ status: "disconnected", lastError: null });
        await get().connect({
          cwd: cwd ?? recoveryTarget?.cwd,
          resumePath: resume,
          executionBinding: executionBinding ?? recoveryTarget?.executionBinding,
        });
        if (get().status === "disconnected") {
          throw new Error(get().lastError || t("agent.piUnavailable"));
        }
      },

      refresh: () => refresh(false),

      setModel: async (m) => {
        const requestSeq = ++modelChangeSeq;
        ++thinkingChangeSeq;
        const controlSeq = ++controlChangeSeq;
        // Invalidate model-specific reads as soon as this selection becomes the latest intent.
        ++thinkingSnapshotSeq;
        const session = sessionRevision;
        pendingControl = controlSeq;
        set({
          currentModel: m,
          availableThinkingLevels: [],
          thinkingLevelsModelKey: thinkingModelKey(m),
          thinkingLevelsStatus: "loading",
          thinkingLevelsError: null,
          lastError: null,
        });
        try {
          const response = await enqueueControl(async () => {
            if (session !== sessionRevision) return;
            return client.request({ type: "set_model", provider: m.provider, modelId: m.id });
          });
          if (!response || controlSeq !== controlChangeSeq) return;
          // Reads reconcile the UI, but the next control can start after the write ACK.
          await refreshThinkingSnapshot(response.success ? { provider: m.provider, id: m.id } : undefined);
          if (response.success || requestSeq !== modelChangeSeq || controlSeq !== controlChangeSeq) return;
          const error = response.error || t("agent.taskFailed");
          set({ lastError: error });
          surfaceSettingFailure("modelPicker.switchFailed", error);
        } catch (error) {
          if (requestSeq !== modelChangeSeq || controlSeq !== controlChangeSeq) return;
          const detail = piRequestErrorText(error);
          await refreshThinkingSnapshot();
          if (requestSeq !== modelChangeSeq || controlSeq !== controlChangeSeq) return;
          set({ lastError: detail });
          surfaceSettingFailure("modelPicker.switchFailed", detail);
        } finally {
          if (pendingControl === controlSeq) pendingControl = null;
        }
      },

      setThinking: async (level) => {
        const requestSeq = ++thinkingChangeSeq;
        const controlSeq = ++controlChangeSeq;
        const model = get().currentModel;
        const expectedModel = model ? { provider: model.provider, id: model.id } : undefined;
        ++thinkingSnapshotSeq;
        const session = sessionRevision;
        pendingControl = controlSeq;
        set({ lastError: null });
        try {
          const response = await enqueueControl(async () => {
            if (session !== sessionRevision) return;
            return client.request({ type: "set_thinking_level", level });
          });
          if (!response || controlSeq !== controlChangeSeq) return;
          await refreshThinkingSnapshot(expectedModel);
          if (response.success || requestSeq !== thinkingChangeSeq || controlSeq !== controlChangeSeq) return;
          const error = response.error || t("agent.taskFailed");
          set({ lastError: error });
          surfaceSettingFailure("thinking.switchFailed", error);
        } catch (error) {
          if (requestSeq !== thinkingChangeSeq || controlSeq !== controlChangeSeq) return;
          const detail = piRequestErrorText(error);
          await refreshThinkingSnapshot(expectedModel);
          if (requestSeq !== thinkingChangeSeq || controlSeq !== controlChangeSeq) return;
          set({ lastError: detail });
          surfaceSettingFailure("thinking.switchFailed", detail);
        } finally {
          if (pendingControl === controlSeq) pendingControl = null;
        }
      },

      cycleModel: async () => {
        const { models, currentModel, setModel } = get();
        if (!models.length) return;
        const idx = models.findIndex(
          (m) => m.id === currentModel?.id && m.provider === currentModel?.provider
        );
        await setModel(models[(idx + 1) % models.length]);
      },
    };
  });
}

const piStores = new Map<string, PiStoreApi>();

export function getPiStore(taskId: string, executionBinding?: ExecutionBinding): PiStoreApi {
  const key = taskId.trim() || DEFAULT_TASK_ID;
  let store = piStores.get(key);
  if (!store) {
    store = createPiStore(key, executionBinding);
    piStores.set(key, store);
  }
  return store;
}

/** Drop every per-task pi store (used when switching projects). */
export function clearPiStores(): void {
  piStores.clear();
}

/** Drop one task's process-state store after its idle Pi process is reclaimed. */
export function clearPiStore(taskId: string): void {
  const key = taskId.trim() || DEFAULT_TASK_ID;
  piStores.delete(key);
}

function activePiStore(): PiStoreApi {
  return getPiStore(getActiveTaskId());
}

function usePiHook(selector?: any, equalityFn?: any): any {
  const taskId = useTaskContext((s) => s.activeTaskId);
  return (getPiStore(taskId) as any)(selector, equalityFn);
}

/**
 * Zustand-compatible facade over the currently focused task's pi store. Using
 * it as a hook re-subscribes when the active conversation switches.
 */
export const usePi = Object.assign(usePiHook, {
  getState: () => activePiStore().getState(),
  setState: (partial: any, replace?: any) => activePiStore().setState(partial, replace),
  subscribe: (listener: any, selector?: any, equalityFn?: any, options?: any) =>
    (activePiStore() as any).subscribe(listener, selector, equalityFn, options),
  getInitialState: () => activePiStore().getInitialState(),
}) as unknown as PiStoreApi;

export function resetPiStoreForTests(): void {
  piStores.clear();
}

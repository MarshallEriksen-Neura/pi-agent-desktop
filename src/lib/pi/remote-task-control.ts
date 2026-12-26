import { create } from "zustand";
import { getPort } from "../backend/composition/container";
import type { ExecutionBinding } from "../backend/ports/execution-target";
import type { RemoteTaskControlOperation, RemoteTaskControlReply, RemoteTaskControlRequest } from "../backend/ports/remote-profiles";

export type RemoteTaskControlState =
  | "checking" | "owned" | "occupied" | "available" | "unavailable" | "externalOwner";

const readOnlyCommands = new Set([
  "get_state", "get_messages", "get_last_assistant_text", "get_available_models",
  "get_available_thinking_levels", "get_session_stats", "get_fork_messages",
  "get_entries", "get_tree", "get_commands",
]);

const CHECK_INTERVAL_MS = 12_000;

export const useRemoteTaskControl = create<{ tasks: Record<string, RemoteTaskControlState> }>(() => ({ tasks: {} }));

export interface TaskControl {
  sendControllerId(): string;
  takeControl(takeover: boolean): Promise<void>;
  onDenied(): void;
  close(release?: boolean): void;
}

const controls = new Map<string, TaskControl>();

function publish(taskId: string, value: RemoteTaskControlState | null): void {
  useRemoteTaskControl.setState(({ tasks }) => {
    if (tasks[taskId] === value) return { tasks };
    const next = { ...tasks };
    if (value === null) delete next[taskId];
    else next[taskId] = value;
    return { tasks: next };
  });
}

async function requestControl(request: RemoteTaskControlRequest): Promise<RemoteTaskControlReply> {
  const port = getPort("remoteProfiles");
  if (!port.taskControl) throw new Error("remoteTaskControlUnsupported");
  return port.taskControl(request);
}

export function watchRemoteTaskControl(
  taskId: string,
  binding: ExecutionBinding,
  request = requestControl,
  controllerId?: string,
): TaskControl | undefined {
  if (binding.kind !== "ssh" || !binding.remoteTaskId || !binding.expectedServerId) return;
  controls.get(taskId)?.close();

  const scope: Omit<RemoteTaskControlRequest, "operation"> = {
    profileId: binding.profileId,
    profileRevision: binding.profileRevision,
    remoteTaskId: binding.remoteTaskId,
    expectedServerId: binding.expectedServerId,
    controllerId: controllerId ?? globalThis.crypto.randomUUID(),
  };
  let state: RemoteTaskControlState = "checking";
  let validUntil = 0;
  let closed = false;
  let attemptedClaim = false;
  let unsupported = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = Promise.resolve();

  const setState = (value: RemoteTaskControlState) => {
    state = value;
    if (!closed) publish(taskId, value);
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    if (closed || unsupported) return;
    timer = setTimeout(() => {
      void enqueue(state === "owned" ? "renew" : "inspect");
    }, CHECK_INTERVAL_MS);
  };

  function enqueue(operation: RemoteTaskControlOperation, explicit = false): Promise<void> {
    const pending = queued.then(async () => {
      if (operation !== "release" && closed) return;
      if (operation === "acquire" || operation === "takeover") attemptedClaim = true;
      const started = performance.now();
      const currentRevision = revision;
      try {
        const result = await request({ ...scope, operation });
        if (closed || currentRevision !== revision) return;
        validUntil = result.owned ? started + result.remainingMs : 0;
        setState(result.owned && validUntil > performance.now() ? "owned" : result.occupied ? "occupied" : "available");
      } catch (error) {
        if (!closed && currentRevision === revision) {
          const code = error instanceof Error ? error.message : String(error);
          const externalOwner = code === "taskControlExternalOwner";
          unsupported = code === "remoteTaskControlUnsupported" || externalOwner;
          validUntil = 0;
          setState(externalOwner ? "externalOwner" : "unavailable");
        }
        if (explicit) throw error;
      } finally {
        schedule();
      }
    });
    queued = pending.catch(() => undefined);
    return pending;
  }

  const control: TaskControl = {
    sendControllerId: () => {
      if (closed || state !== "owned" || performance.now() >= validUntil) {
        if (!closed && state === "owned") control.onDenied();
        throw new Error("taskControlRequired");
      }
      return scope.controllerId;
    },
    takeControl: (takeover) => enqueue(takeover ? "takeover" : "acquire", true),
    onDenied: () => {
      if (closed) return;
      ++revision;
      validUntil = 0;
      setState("occupied");
      void enqueue("inspect");
    },
    close: (release = true) => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      if (controls.get(taskId) === control) {
        controls.delete(taskId);
        publish(taskId, null);
      }
      if (attemptedClaim && release) void enqueue("release");
    },
  };

  controls.set(taskId, control);
  publish(taskId, state);
  void enqueue("acquire");
  return control;
}

export function remoteTaskStopController(taskId: string): string | undefined {
  return controls.get(taskId)?.sendControllerId();
}

export function invalidateRemoteTaskControl(taskId: string): void {
  controls.get(taskId)?.onDenied();
}

export function takeRemoteTaskControl(taskId: string, takeover: boolean): Promise<void> {
  const control = controls.get(taskId);
  return control ? control.takeControl(takeover) : Promise.reject(new Error("taskControlRequired"));
}

export function controllerForCommand(control: TaskControl | undefined, type: string): string | undefined {
  return readOnlyCommands.has(type) ? undefined : control?.sendControllerId();
}

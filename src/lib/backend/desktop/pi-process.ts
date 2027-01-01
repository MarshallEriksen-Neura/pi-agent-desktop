import { listen } from "@tauri-apps/api/event";
import type {
  PiProcessExit,
  PiProcessPort,
  PiProcessStartOptions,
} from "../ports/pi-process";
import { DEFAULT_TASK_ID, PiInputTooLargeError } from "../ports/pi-process";
import type { ExecutionBinding } from "../ports/execution-target";
import { desktopInvoke } from "./invoke";
import { ensureThinkingDefaults } from "../../pi/auto-thinking";
import type { PiCommand } from "../../pi/protocol";
import { createAttachCursor, parseAttachFrame } from "../../pi/remote-attach";
import { controllerForCommand, watchRemoteTaskControl, type TaskControl } from "../../pi/remote-task-control";

type Unlisten = () => void;
type EventHandler = (event: { payload: unknown }) => void;

export interface DesktopPiProcessDependencies {
  listen(event: string, handler: EventHandler): Promise<Unlisten>;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  requestControl?: Parameters<typeof watchRemoteTaskControl>[2];
  prepareThinking?: (binding: ExecutionBinding) => Promise<boolean>;
}

const DEFAULT_DEPENDENCIES: DesktopPiProcessDependencies = {
  prepareThinking: ensureThinkingDefaults,
  listen: (event, handler) => listen<unknown>(event, handler),
  invoke: (command, args) => desktopInvoke(command, args),
};

/**
 * A key for one outbound message, matching the launcher's `[A-Za-z0-9_.-]{1,128}`.
 *
 * Monotonic counter plus a per-process random prefix: the counter alone would collide
 * across desktop restarts against a task that outlived one, and the launcher treats a
 * repeated key with a *different* payload as a conflict rather than a retry.
 */
const KEY_PREFIX = Math.random().toString(36).slice(2, 10);
let keySequence = 0;
function nextIdempotencyKey(): string {
  keySequence += 1;
  return `k-${KEY_PREFIX}-${keySequence}`;
}

/** Payload shape of the `pi://line` / `pi://stderr` events. */
interface PiLineEventPayload {
  taskId: string;
  generation: number;
  targetId: string;
  line: string;
}

/** Payload shape of the `pi://exit` event. */
interface PiExitEventPayload {
  taskId: string;
  generation: number;
  targetId: string;
  code: number | null;
}

interface PiStartResult {
  generation: number;
  targetId: string;
}

type PendingEvent =
  | { kind: "line"; payload: PiLineEventPayload }
  | { kind: "stderr"; payload: PiLineEventPayload }
  | { kind: "exit"; payload: PiExitEventPayload };

function isLinePayload(value: unknown): value is PiLineEventPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PiLineEventPayload).taskId === "string" &&
    typeof (value as PiLineEventPayload).generation === "number" &&
    typeof (value as PiLineEventPayload).targetId === "string" &&
    typeof (value as PiLineEventPayload).line === "string"
  );
}

function isExitPayload(value: unknown): value is PiExitEventPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PiExitEventPayload).taskId === "string" &&
    typeof (value as PiExitEventPayload).generation === "number" &&
    typeof (value as PiExitEventPayload).targetId === "string"
  );
}

export class DesktopPiProcessPort implements PiProcessPort {
  readonly taskId: string;
  private readonly lineHandlers = new Set<(line: string) => void>();
  private readonly stderrHandlers = new Set<(line: string) => void>();
  private readonly exitHandlers = new Set<(exit: PiProcessExit) => void>();
  private unlistenLine: Unlisten | null = null;
  private unlistenStderr: Unlisten | null = null;
  private unlistenExit: Unlisten | null = null;
  private generation: number | null = null;
  private targetId = "local";
  private starting = false;
  private stopEpoch = 0;
  private startOperation: Promise<void> | null = null;
  private pendingEvents: PendingEvent[] = [];
  private readonly transcriptResetHandlers = new Set<() => void>();
  private readonly detachedSendKeys = new Map<string, string>();
  private detachedTaskIdentity: string | null = null;
  private journalTaskId: string | null = null;
  private control: TaskControl | undefined;
  private rpcPrefix: string | undefined;
  private controllerId: string | undefined;
  private pendingAttach: {
    taskId: string;
    binding: ExecutionBinding;
    accept(): void;
    reject(error: Error): void;
  } | undefined;
  /**
   * Non-null exactly when the child is `--attach`, i.e. a detached remote target.
   *
   * Created per start, because a reattach replays from a cursor the caller supplies and
   * the decoder has to begin counting from there rather than from zero.
   */
  private cursor: ReturnType<typeof createAttachCursor> | null = null;

  constructor(
    taskId = DEFAULT_TASK_ID,
    private readonly executionBinding?: ExecutionBinding,
    private readonly dependencies: DesktopPiProcessDependencies = DEFAULT_DEPENDENCIES,
  ) {
    this.taskId = taskId;
  }

  async start(options: PiProcessStartOptions = {}): Promise<void> {
    if (this.startOperation) throw new Error("Pi is already starting");
    const operation = this.startInternal(options);
    this.startOperation = operation;
    try {
      await operation;
    } finally {
      if (this.startOperation === operation) this.startOperation = null;
    }
  }

  private async startInternal(options: PiProcessStartOptions): Promise<void> {
    const startStopEpoch = this.stopEpoch;
    const binding =
      options.executionBinding ?? this.executionBinding ?? { kind: "local", targetId: "local" };
    // The binding already carries the signal: `remoteTaskId` is present exactly when the
    // profile is detached, an invariant `validate_binding` enforces on the Rust side. So
    // the adapter needs no second source of truth for the lifecycle.
    const remoteTaskId = binding.kind === "ssh" ? binding.remoteTaskId ?? null : null;
    const detached = remoteTaskId !== null;
    const nextTargetId = targetIdForBinding(binding);
    const serverId = binding.kind === "ssh" ? binding.expectedServerId : undefined;
    const nextDetachedTaskIdentity = detached ? JSON.stringify([nextTargetId, serverId, remoteTaskId]) : null;
    if (this.detachedTaskIdentity !== nextDetachedTaskIdentity) {
      this.detachedSendKeys.clear();
      this.controllerId = undefined;
    }
    this.detachedTaskIdentity = nextDetachedTaskIdentity;
    this.targetId = nextTargetId;
    this.generation = null;
    this.starting = true;
    this.pendingEvents = [];
    let startedGeneration: number | undefined;
    try {
      await this.ensureListeners();
      // Attached SSH sessions check defaults alongside startup in the Pi store.
      // Detached tasks are prepared before ensureTask. Reattaching never mutates settings.
      if (binding.kind === "local" && startStopEpoch === this.stopEpoch && this.dependencies.prepareThinking) {
        await this.dependencies.prepareThinking(binding);
      }
      if (startStopEpoch !== this.stopEpoch) {
        throw new Error("Pi start was cancelled");
      }
      // A detached remote target speaks attach frames, so the decoder has to exist
      // before the first line can arrive. Seeded with the caller's cursor: it counts
      // forward from what has already been applied, not from zero.
      this.cursor = detached ? createAttachCursor(options.attachAfter ?? 0) : null;
      this.journalTaskId = remoteTaskId;
      const started = await this.dependencies.invoke<PiStartResult>("pi_start", {
        taskId: this.taskId,
        cwd: options.cwd ?? null,
        binary: null,
        resumePath: options.resumePath ?? null,
        ...(options.expectedNativeSessionId ? { expectedNativeSessionId: options.expectedNativeSessionId } : {}),
        executionBinding: binding,
        attachAfter: options.attachAfter ?? null,
      });
      if (started.targetId !== this.targetId) {
        await stopExpectedProcess(this.dependencies.invoke, this.taskId, started.generation, started.targetId).catch(
          () => undefined,
        );
        throw new Error(`Pi started on unexpected target ${started.targetId}`);
      }
      if (startStopEpoch !== this.stopEpoch) {
        await stopExpectedProcess(
          this.dependencies.invoke,
          this.taskId,
          started.generation,
          started.targetId,
        );
        throw new Error("Pi start was cancelled");
      }
      this.generation = started.generation;
      startedGeneration = started.generation;
      const guarded = binding.kind === "ssh" && !!binding.expectedServerId && !!remoteTaskId;
      let attachReady: Promise<void> | undefined;
      if (guarded && remoteTaskId) {
        attachReady = this.expectAttach(remoteTaskId, binding);
      } else {
        this.rpcPrefix = undefined;
      }
      this.starting = false;
      const pending = this.pendingEvents;
      this.pendingEvents = [];
      pending.forEach((event) => this.dispatchEvent(event));
      if (attachReady) {
        await attachReady;
        if (this.generation === null) throw new Error("remoteTaskChannelClosed");
      }
    } catch (error) {
      const generation = startedGeneration;
      this.generation = null;
      this.releaseControl();
      if (generation !== undefined && startStopEpoch === this.stopEpoch) {
        await stopExpectedProcess(this.dependencies.invoke, this.taskId, generation, this.targetId).catch(() => undefined);
      }
      this.starting = false;
      this.pendingEvents = [];
      this.cleanupListeners();
      throw error;
    }
  }

  async send(command: PiCommand): Promise<void> {
    if (this.generation === null || this.pendingAttach) throw new Error("Pi is not running");
    const control = this.control;
    const controllerId = controllerForCommand(control, command.type);
    const id = (command as { id?: string }).id;
    // Several desktops receive responses from the same journal. An RPC id
    // must be unique across attachments, including callers that supply an id.
    // Extension response ids address a pending question on Pi and stay intact.
    const wireCommand = this.rpcPrefix && id && command.type !== "extension_ui_response"
      ? { ...command, id: this.rpcPrefix + id }
      : command;
    const line = JSON.stringify(wireCommand);
    const requestId = command.type === "prompt" || command.type === "follow_up" ? (id || null) : null;
    let idempotencyKey: string | null = null;
    if (this.cursor !== null) {
      // A correlated turn retry keeps its request id. Retain the matching launcher key
      // until the response arrives: an invoke success proves FIFO delivery, but a later
      // client timeout still cannot prove whether Pi accepted and started the turn.
      idempotencyKey = requestId
        ? this.detachedSendKeys.get(requestId) ?? nextIdempotencyKey()
        : nextIdempotencyKey();
      if (requestId) this.detachedSendKeys.set(requestId, idempotencyKey);
    }
    try {
      await this.dependencies.invoke("pi_send", {
        taskId: this.taskId,
        line,
        expectedGeneration: this.generation,
        expectedTargetId: this.targetId,
        idempotencyKey,
        ...(controllerId ? { controllerId } : {}),
      });
    } catch (error) {
      // An older desktop backend may enforce a smaller limit than the UI.
      const detail = error instanceof Error ? error.message : String(error);
      const rejected = /^write to pi failed: process input exceeded (\d+) bytes$/.exec(detail);
      if (rejected) throw new PiInputTooLargeError(Number(rejected[1]));
      if (controllerId && String(error).includes("taskControlRequired")) control?.onDenied();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.stopEpoch += 1;
    this.pendingAttach?.reject(new Error("Pi start was cancelled"));
    const startOperation = this.startOperation;
    const generation = this.generation;
    const targetId = this.targetId;
    this.starting = false;
    this.generation = null;
    this.pendingEvents = [];
    this.detachedSendKeys.clear();
    this.detachedTaskIdentity = null;
    this.controllerId = undefined;
    this.releaseControl();
    this.cleanupListeners();
    try {
      if (generation !== null) {
        await stopExpectedProcess(this.dependencies.invoke, this.taskId, generation, targetId);
      }
    } finally {
      await startOperation?.catch(() => undefined);
    }
  }

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return once(() => {
      this.lineHandlers.delete(handler);
    });
  }

  onStderr(handler: (line: string) => void): () => void {
    this.stderrHandlers.add(handler);
    return once(() => {
      this.stderrHandlers.delete(handler);
    });
  }

  onExit(handler: (exit: PiProcessExit) => void): () => void {
    this.exitHandlers.add(handler);
    return once(() => {
      this.exitHandlers.delete(handler);
    });
  }

  private async ensureListeners(): Promise<void> {
    if (!this.unlistenLine) {
      this.unlistenLine = await this.dependencies.listen("pi://line", (event) => {
        const payload = event.payload;
        if (!isLinePayload(payload) || payload.taskId !== this.taskId) return;
        this.receiveEvent({ kind: "line", payload });
      });
    }
    if (!this.unlistenStderr) {
      this.unlistenStderr = await this.dependencies.listen("pi://stderr", (event) => {
        const payload = event.payload;
        if (!isLinePayload(payload) || payload.taskId !== this.taskId) return;
        this.receiveEvent({ kind: "stderr", payload });
      });
    }
    if (!this.unlistenExit) {
      this.unlistenExit = await this.dependencies.listen("pi://exit", (event) => {
        const payload = event.payload;
        if (!isExitPayload(payload) || payload.taskId !== this.taskId) return;
        this.receiveEvent({ kind: "exit", payload });
      });
    }
  }

  private receiveEvent(event: PendingEvent): void {
    if (event.payload.targetId !== this.targetId) return;
    if (this.starting) {
      this.pendingEvents.push(event);
      return;
    }
    this.dispatchEvent(event);
  }

  private observePiResponse(line: string): void {
    if (this.detachedSendKeys.size === 0) return;
    try {
      const event = JSON.parse(line) as { type?: unknown; id?: unknown };
      if (event.type === "response" && typeof event.id === "string") {
        this.detachedSendKeys.delete(event.id);
      }
    } catch {
      // Non-JSON diagnostics are forwarded unchanged and cannot settle a request key.
    }
  }

  private expectAttach(taskId: string, binding: ExecutionBinding): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        this.pendingAttach = undefined;
      };
      const timer = setTimeout(() => {
        this.pendingAttach?.reject(new Error("remoteTaskAttachTimeout"));
      }, 15_000);
      this.pendingAttach = {
        taskId,
        binding,
        accept: () => { settle(); resolve(); },
        reject: (error) => { settle(); reject(error); },
      };
    });
  }

  private addressedPiLine(line: string): string | null {
    if (!this.rpcPrefix) return line;
    try {
      const event = JSON.parse(line);
      if (!event || typeof event.id !== "string") return line;
      if (event.type !== "response" && event.type !== "bash_execution_update") return line;
      if (!event.id.startsWith(this.rpcPrefix)) return null;
      return JSON.stringify({ ...event, id: event.id.slice(this.rpcPrefix.length) });
    } catch {
      return line;
    }
  }

  private dispatchEvent(event: PendingEvent): void {
    if (event.payload.generation !== this.generation) return;
    if (event.kind === "line") {
      // On a detached target the child is `--attach`, so a line is a frame wrapping a
      // journal record rather than raw pi JSONL. This is the only place that knows the
      // difference: everything downstream receives pi lines either way.
      if (this.cursor !== null) {
        const opening = this.pendingAttach;
        if (opening) {
          const frame = parseAttachFrame(event.payload.line);
          if (!frame) return;
          if ("ok" in frame) {
            opening.reject(new Error(frame.errorCode));
            this.finishExit({ code: null });
            return;
          }
          if (frame.type !== "attached" || frame.remoteTaskId !== opening.taskId || frame.state !== "running") {
            opening.reject(new Error("remoteTaskChannelClosed"));
            this.finishExit({ code: null });
            return;
          }
          this.controllerId ??= globalThis.crypto.randomUUID();
          this.control = watchRemoteTaskControl(this.taskId, opening.binding, this.dependencies.requestControl, this.controllerId);
          this.rpcPrefix ??= "desk-" + globalThis.crypto.randomUUID() + ":";
          opening.accept();
        }
        const step = this.cursor.accept(event.payload.line);
        if (step.failure !== undefined) {
          // The launcher refused the attach outright. Reported as a channel end, since
          // that is what it is — and pointedly *not* as pi exiting.
          this.finishExit({ code: null });
          return;
        }
        if (step.resetTranscript) {
          this.transcriptResetHandlers.forEach((handler) => handler());
        }
        step.lines.forEach((line) => {
          const addressed = this.addressedPiLine(line);
          if (addressed === null) return;
          this.observePiResponse(addressed);
          this.lineHandlers.forEach((handler) => handler(addressed));
        });
        step.diagnostics.forEach((line) => {
          this.stderrHandlers.forEach((handler) => handler(line));
        });
        if (step.detached !== undefined) {
          this.finishExit({
            // Only `taskExited` carries pi's own code. The other two are the channel's
            // outcomes, and reporting a code for them would claim pi died when it did not.
            code: step.detached.reason === "taskExited" ? step.detached.exitCode : null,
            detachReason: step.detached.reason,
          });
        }
        return;
      }
      this.observePiResponse(event.payload.line);
      this.lineHandlers.forEach((handler) => handler(event.payload.line));
      return;
    }
    if (event.kind === "stderr") {
      this.stderrHandlers.forEach((handler) => handler(event.payload.line));
      return;
    }
    this.finishExit({ code: event.payload.code ?? null });
  }

  /**
   * The highest sequence handed to the chat pipeline, or `null` on a target that has no
   * journal.
   *
   * Survives the process generation on purpose: a reattach is a new generation against
   * the same remote task, so this is what makes replay resumable rather than repeated.
   */
  get remoteJournalTaskId(): string | null {
    return this.journalTaskId;
  }

  get appliedSequence(): number | null {
    return this.cursor?.appliedSequence ?? null;
  }

  /**
   * The transcript is incomplete from here — records were evicted before this attach
   * could read them, so the caller has to discard what it has and rebuild from what
   * follows.
   */
  onTranscriptReset(handler: () => void): () => void {
    this.transcriptResetHandlers.add(handler);
    return once(() => {
      this.transcriptResetHandlers.delete(handler);
    });
  }

  private releaseControl(release = true): void {
    this.control?.close(release);
    this.control = undefined;
  }

  private finishExit(exit: PiProcessExit): void {
    this.pendingAttach?.reject(new Error("remoteTaskChannelClosed"));
    // A dropped channel leaves the task alive. Keep the same controller id
    // for a reconnect so the server can recognize its own unexpired lease.
    this.releaseControl(exit.detachReason !== undefined);
    this.generation = null;
    this.starting = false;
    this.pendingEvents = [];
    this.cleanupListeners();
    this.exitHandlers.forEach((handler) => handler(exit));
  }

  private cleanupListeners(): void {
    this.unlistenLine?.();
    this.unlistenStderr?.();
    this.unlistenExit?.();
    this.unlistenLine = null;
    this.unlistenStderr = null;
    this.unlistenExit = null;
  }
}

export function createDesktopPiProcessPort(
  taskId = DEFAULT_TASK_ID,
  executionBinding?: ExecutionBinding,
): PiProcessPort {
  return new DesktopPiProcessPort(taskId, executionBinding);
}
async function stopExpectedProcess(
  invoke: DesktopPiProcessDependencies["invoke"],
  taskId: string,
  expectedGeneration: number,
  expectedTargetId: string,
): Promise<void> {
  await invoke("pi_stop", { taskId, expectedGeneration, expectedTargetId });
}

function targetIdForBinding(binding: ExecutionBinding): string {
  return binding.kind === "ssh" ? `ssh:${binding.profileId}` : binding.targetId;
}

function once(cleanup: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    cleanup();
  };
}

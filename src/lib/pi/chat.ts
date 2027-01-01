"use client";

import { create } from "zustand";
import type { StoreApi, UseBoundStore } from "zustand";
import type { RecordedDiffStat } from "./diff-stat";
import { getPiClient, PiRequestError } from "./client";
import { piRequestErrorText } from "./request-error";
import { outputTruncation } from "./protocol";
import type {
  PiCommand,
  PiEvent,
  CompactionReason,
  AssistantMessageEvent,
  PiImage,
  InputReceipt,
} from "./protocol";
import { showNotification } from "../notifications";
import { useUI } from "../store";
import { getPiStore } from "./store";
import { useExtUi, MODAL_METHODS } from "./ext-ui";
import { t } from "../i18n";
import { restoreFromTray } from "../window-close";
import { piManagementTargetKey } from "../backend/ports/pi-management";
import { useRemoteTaskControl } from "./remote-task-control";
import { getChatRecoveryTarget } from "../orchestration/chat-recovery";
import {
  getActiveTaskId,
  useTaskContext,
  getSessionTitle,
  focusSession,
} from "./task-context";
import { DEFAULT_TASK_ID } from "../backend/ports/pi-process";
import { dataUrlToPiImage, toolMedia } from "./tool-media";
import { withDrawingContext } from "./direct-image-context";
import { usePiSettings } from "./settings";
import { getPort } from "../backend/composition/container";
import { imageGenerationError, type ImageGenerationRequest } from "./image-generation";

type ImageTurnRequest = ImageGenerationRequest & { targetKey?: string };

export interface ChatToolCall {
  id: string;
  name: string;
  args?: unknown;
  status: "running" | "done" | "error";
  images?: string[];
  omittedImages?: boolean;
  durationMs?: number;
  /** Exact +/- metrics preserved with restored Pi tool results. */
  diffStat?: RecordedDiffStat;
  /**
   * When the call started. The file inspector needs it to tell whether the file
   * on disk today is still what a `Read` actually read — absent on transcripts
   * restored from history, where the panel simply drops that hint.
   */
  at?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** pasted image attachments as data URLs — rendered in the bubble, persisted with the transcript */
  images?: string[];
  /** A desktop-only turn. Keep the prompt and references in text/images exactly once. */
  imageGeneration?: Omit<ImageTurnRequest, "prompt" | "images">;
  thinking: string;
  tools: ChatToolCall[];
  streaming: boolean;
  /** true when this message represents a failed run (pi error / crash / not connected) */
  isError?: boolean;
  /** Unrecovered output limit. Short Responses completions can signal exhausted context. */
  truncated?: "length" | "short";
  /** one-line human summary of the failure — the headline of the error notice */
  errorText?: string;
  /** raw upstream/technical detail, shown monospaced under the summary */
  errorDetail?: string;
  /**
   * Set on user messages handed to pi while a turn was already in flight:
   * `steer` was injected into that turn, `followUp` waited for it to end.
   * Absent on ordinary prompts.
   */
  delivery?: DeliveryMode;
  /** Delivery is confirmed by Pi consuming the input, not by a successful queue ACK. */
  deliveryStatus?: "pending" | "delivered" | "withdrawn" | "unknown";
}

/** How a message reaches pi when a turn is already running. */
export type DeliveryMode = "steer" | "followUp";

/**
 * A message handed to pi mid-turn that pi has not consumed yet.
 *
 * pi is authoritative about how many of these are still pending (`queue_update`);
 * we are authoritative about their text, because the event's item shape is not
 * pinned down by the protocol types.
 */
export interface QueueEntry {
  /** Local entries share their user bubble's id. */
  id: string;
  kind: DeliveryMode;
  unconfirmed?: boolean;
  /** original text, or "" for an item pi reported that we never sent ourselves */
  text: string;
  /** Pi echoes the full prompt including any desktop-only drawing context. */
  wireText?: string;
}

export interface RetryState {
  attempt: number;
  maxAttempts: number;
  reason?: string;
  status: "loading" | "success" | "error";
  /** Distinguishes assistant-turn retries from compaction/branch-summary retries. */
  scope?: "request" | "summarization";
  /** how many attempt sequences pi has started for this turn (1 = the first) */
  rounds?: number;
}

export interface CompactionNotice {
  phase: "running" | "success" | "cancelled" | "failed";
  reason: CompactionReason;
  startedAt: number;
  endedAt?: number;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  error?: string;
  customInstructions?: string;
}

interface ChatStore {
  messages: ChatMessage[];
  /** Explicit local submissions only. Replaying history or receiving an echo must not steal the viewport. */
  submittedRevision: number;
  streaming: boolean;
  compacting?: CompactionReason;
  compactionNotice?: CompactionNotice;
  compact: (customInstructions?: string) => Promise<void>;
  dismissCompaction: () => void;
  generatingImage: boolean;
  generateImage: (request: ImageTurnRequest) => Promise<void>;
  initialized: boolean;
  /** true while this task is waiting on the user (extension approval/input) */
  waiting: boolean;
  /** messages already handed to pi mid-turn and not consumed yet */
  queue: QueueEntry[];
  stopping: boolean;
  withdrawn: string;
  dismissWithdrawn: () => void;
  activeRetries: Map<string, RetryState>;

  init: () => void;
  /** Release global subscriptions when the owning Pi client is discarded. */
  dispose: () => void;
  send: (text: string, images?: string[]) => Promise<void>;
  /** inject into the running turn — pi picks it up without finishing first */
  steer: (text: string, images?: string[]) => Promise<void>;
  /** hand to pi's queue — it runs once the current turn ends */
  followUp: (text: string, images?: string[]) => Promise<void>;
  abort: () => Promise<void>;
  clear: () => void;
  /** Re-run the last user prompt, replacing the failed turn that followed it. */
  retryLast: () => Promise<void>;
  /** Replace the conversation with persisted messages (session restore/switch). */
  load: (messages: ChatMessage[]) => void;
  /** drop the local view of pi's queue (abort / session switch) */
  clearQueue: () => void;
  addRetry: (id: string, state: RetryState) => void;
  updateRetry: (id: string, updates: Partial<RetryState>) => void;
  removeRetry: (id: string) => void;
}

export type ChatStoreApi = UseBoundStore<StoreApi<ChatStore>>;

export function imageInputIssue(taskId: string): string | undefined {
  const binding = getChatRecoveryTarget(taskId)?.executionBinding;
  if (binding?.kind !== "ssh" && usePiSettings.getState().effective().images?.blockImages) {
    return t("agent.visionBlocked");
  }
  const input = getPiStore(taskId).getState().currentModel?.input;
  if (Array.isArray(input) && !input.includes("image")) return t("agent.visionUnavailable");
}

/**
 * The one retry row. pi retries a request sequentially, so every attempt is the
 * same event in the user's eyes — a fresh key per `auto_retry_start` used to
 * turn a rate-limited provider into a wall of stacked banners.
 */
const RETRY_ID = "retry-active";
const SUMMARY_RETRY_ID = "summarization-retry-active";

/** pull the text out of a `queue_update` item — its shape is not in the spec */
function queueItemText(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const o = item as Record<string, unknown>;
    for (const k of ["message", "text", "content", "prompt"]) {
      if (typeof o[k] === "string") return o[k] as string;
    }
  }
  return "";
}

/**
 * Pi reports each lane separately, before the corresponding RPC response.
 * A snapshot for A can arrive while B is still in flight. Keep B until seen
 * or acknowledged. For identical confirmed messages, consume oldest first.
 */
function reconcileQueue(
  local: QueueEntry[],
  nextId: () => string,
  steering?: unknown[],
  followUp?: unknown[],
  direct?: QueueEntry
): QueueEntry[] {
  const lanes: [DeliveryMode, unknown[] | undefined][] = [
    ["steer", steering],
    ["followUp", followUp],
  ];
  const out: QueueEntry[] = [];
  for (const [kind, items] of lanes) {
    const mine = local.filter((q) => q.kind === kind);
    if (!Array.isArray(items)) {
      out.push(...mine);
      continue;
    }
    const confirmed = new Map<string, QueueEntry[]>();
    const sending: QueueEntry[] = [];
    for (const entry of mine) {
      if (entry.unconfirmed) sending.push(entry);
      else {
        const key = entry.wireText ?? entry.text;
        const matches = confirmed.get(key) ?? [];
        matches.push(entry);
        confirmed.set(key, matches);
      }
    }
    const texts = items.map(queueItemText);
    // Pop from the end so a shorter snapshot keeps the newest duplicates.
    const kept = texts.slice().reverse().map((text) => confirmed.get(text)?.pop()).reverse();
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i];
      const match = kept[i];
      if (match) {
        out.push(match);
        continue;
      }
      if (direct && direct.kind === kind && (direct.wireText ?? direct.text) === text) {
        out.push(direct);
        direct = undefined;
        continue;
      }
      // Templates and input hooks can change the text before Pi queues it.
      const index = sending.findIndex((q) => (q.wireText ?? q.text) === text);
      const entry = sending.splice(Math.max(0, index), 1)[0];
      out.push(entry?.wireText === text
        ? { id: entry.id, kind, text: entry.text, wireText: text }
        : { id: entry?.id ?? nextId(), kind, text });
    }
    out.push(...sending);
  }
  return out;
}

function finishQueued(messages: ChatMessage[], entries: QueueEntry[], status: NonNullable<ChatMessage["deliveryStatus"]>) {
  if (!entries.length) return messages;
  const ids = new Set(entries.map((q) => q.id));
  const updated = messages.map((m) => ids.has(m.id) ? { ...m, deliveryStatus: status } : m);
  // Steering can overtake a previously submitted follow-up. Keep waiting
  // bubbles below the transcript so each reply follows the input Pi consumed.
  if (status !== "delivered") return updated;
  return [
    ...updated.filter((m) => m.deliveryStatus !== "pending"),
    ...updated.filter((m) => m.deliveryStatus === "pending"),
  ];
}

/** immutable update of the last assistant message */
function patchLastAssistant(
  messages: ChatMessage[],
  fn: (m: ChatMessage) => ChatMessage
): ChatMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      const next = [...messages];
      next[i] = fn(messages[i]);
      return next;
    }
  }
  return messages;
}

/** stderr lines that look like a real failure rather than ordinary logging */
const STARTUP_WARNING = /No models match pattern|Could not restore model|invalid models\.json/i;
const STDERR_ERROR = /\b(error|exception|failed|fatal|unauthorized|forbidden|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|[45]\d\d)\b/i;

/** last toast time per message, so a stack trace cannot flood the UI */
const stderrToastAt = new Map<string, number>();
const STDERR_TOAST_THROTTLE_MS = 5000;

/**
 * Provider failures arrive as the raw upstream body — pi passes the response
 * through verbatim, e.g.
 * `429: {"message":"rpm exhausted","type":"quota_exceeded_error","code":"8"}`.
 * Keep the status prefix and the human sentence, drop the JSON envelope.
 */
export function formatUpstreamError(raw: string): string {
  const s = raw.trim();
  const at = s.indexOf("{");
  if (at === -1) return s;
  let body: unknown;
  try {
    body = JSON.parse(firstJsonObject(s, at) ?? s.slice(at));
  } catch {
    return s; // truncated body, or prose that just happens to contain a brace
  }
  const detail = upstreamErrorDetail(body);
  if (!detail) return s;
  const prefix = s.slice(0, at).replace(/[\s:—–-]+$/u, "").trim();
  return prefix ? `${prefix} ${detail}` : detail;
}

/** Isolate the first JSON object from provider text that may append SSE frames. */
function firstJsonObject(value: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < value.length; i++) {
    const ch = value[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return value.slice(start, i + 1);
  }

  return null;
}

/** `{message}` / `{error:{message}}` / `{error:"…"}` — the shapes providers use */
function upstreamErrorDetail(body: unknown): string {
  if (typeof body === "string") return body;
  if (!body || typeof body !== "object") return "";
  const o = body as Record<string, unknown>;
  for (const k of ["message", "error_description", "detail"]) {
    if (typeof o[k] === "string" && o[k]) return o[k] as string;
  }
  return o.error ? upstreamErrorDetail(o.error) : "";
}

/** A provider failure can arrive only on the final assistant message snapshot. */
function assistantMessageError(
  message: unknown
): { summary: string; detail: string } | null {
  if (!message || typeof message !== "object") return null;
  const snapshot = message as Record<string, unknown>;
  if (snapshot.role !== "assistant" || snapshot.stopReason === "aborted") return null;

  const raw =
    typeof snapshot.errorMessage === "string"
      ? snapshot.errorMessage.trim()
      : "";
  const reason =
    typeof snapshot.stopReason === "string" ? snapshot.stopReason : "error";
  if (!raw && reason !== "error") return null;

  return {
    summary: modelErrorSummary(reason),
    detail: raw ? formatUpstreamError(raw) : "",
  };
}

/**
 * Headline for a model-layer failure.
 *
 * pi reports `reason: "error"` for the whole generic bucket, so repeating it in
 * the headline ("模型返回错误（error）") is noise — name the reason only when it
 * actually says something.
 */
function modelErrorSummary(reason: string): string {
  return !reason || reason === "error"
    ? t("agent.modelFailed")
    : t("agent.modelError", { reason });
}

/** drop retry rows that are still spinning — the turn they belong to is over */
function dropLoadingRetries(
  retries: Map<string, RetryState>
): Map<string, RetryState> {
  const next = new Map<string, RetryState>();
  for (const [id, r] of retries) if (r.status !== "loading") next.set(id, r);
  return next;
}

/**
 * Create an independent chat store for one task (conversation). Each task owns
 * its own pi client/process, its own message transcript and its own queue —
 * parallel conversations stream into their own stores without interference.
 */
export function createChatStore(taskId: string) {
  const client = getPiClient(taskId);
  const endFocusedRun = () => {
    if (getActiveTaskId() === taskId) useUI.getState().endAgentRun();
  };
  let unsubscribeExtUi: (() => void) | undefined;
  let seq = 0;
  const nid = () => `msg-${++seq}`;
  let qseq = 0;
  const qid = () => `q-${++qseq}`;
  const promptRequestIds = new Map<string, string>();
  let promptWait: AbortController | undefined;
  let directCandidate: QueueEntry | undefined;
  // Pi can omit a length-limited attempt and retry after compaction.
  // Only a settled run with no replacement reply is a terminal truncation.
  let pendingLength: { kind: NonNullable<ChatMessage["truncated"]>; detail?: string } | undefined;
  const deliveryWaits = new Set<AbortController>();
  const cancelPromptWaits = () => {
    promptWait?.abort();
    directCandidate = undefined;
    pendingLength = undefined;
    for (const wait of deliveryWaits) wait.abort();
    deliveryWaits.clear();
  };
  let imageRun: AbortController | undefined;
  const discardImage = () => {
    const previous = imageRun;
    imageRun = undefined;
    previous?.abort();
  };
  let promptActivityRevision = 0;
  let lifecycle = 0;
  let pendingStderr = "";

  return create<ChatStore>()((set, get) => {
    const piStore = () => getPiStore(taskId);

    // The event and the RPC reply describe the same manual run. The object
    // identifies that run even when a retry starts in the same millisecond.
    const finishCompaction = (
      run: CompactionNotice | undefined,
      phase: Exclude<CompactionNotice["phase"], "running">,
      result?: unknown,
      error?: string,
    ) => {
      if (run?.phase !== "running" || get().compactionNotice !== run) return;
      const counts = result as { tokensBefore?: unknown; estimatedTokensAfter?: unknown } | undefined;
      const count = (value: unknown) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      const notice: CompactionNotice = {
        reason: run.reason, startedAt: run.startedAt, endedAt: Date.now(), phase,
      };
      if (phase === "success") {
        notice.tokensBefore = count(counts?.tokensBefore);
        notice.estimatedTokensAfter = count(counts?.estimatedTokensAfter);
      } else if (phase === "failed") {
        notice.error = error ? formatUpstreamError(error).slice(0, 500) : t("compaction.interrupted");
        notice.customInstructions = run.customInstructions;
      }
      // Some hosts omit summarization_retry_finished on cancellation or exit.
      // A stale retry would keep Stop visible and prevent a manual retry.
      if (get().activeRetries.has(SUMMARY_RETRY_ID)) get().removeRetry(SUMMARY_RETRY_ID);
      set((s) => ({
        compacting: undefined,
        compactionNotice: notice,
        ...(phase === "success" && run.reason === "manual" ? {
          messages: s.messages.map((m) => m.truncated
            ? { ...m, truncated: undefined, errorText: t("agent.outputTruncated") } : m),
        } : {}),
      }));
    };

    const reflectRequestFailure = (error: unknown) => {
      if (
        error instanceof PiRequestError &&
        (error.kind === "send" || error.kind === "exit")
      ) {
        piStore().setState({
          status: "disconnected",
          lastError: error.detail || error.message,
        });
      }
    };

    /** immutable update that appends (or upgrades the last) assistant message to an error bubble */
    const appendAssistantError = (summary: string, detail?: string) => {
      return (s: ChatStore): Partial<ChatStore> => {
        const last = s.messages[s.messages.length - 1];
        const hasCurrentAssistant = last?.role === "assistant";
        return {
          streaming: false,
          messages: hasCurrentAssistant
            ? patchLastAssistant(s.messages, (m) => ({
                ...m,
                streaming: false,
                isError: true,
                errorText: summary,
                ...(detail ? { errorDetail: detail } : {}),
              }))
            : [
                ...s.messages,
                {
                  id: nid(),
                  role: "assistant" as const,
                  text: "",
                  thinking: "",
                  tools: [],
                  streaming: false,
                  isError: true,
                  errorText: summary,
                  ...(detail ? { errorDetail: detail } : {}),
                },
              ],
        };
      };
    };

    /**
     * Throttled warning toast for error-looking stderr while pi is still alive.
     * `warning` (not `error`) on purpose: stderr has no defined semantics upstream,
     * so a keyword hit is a hint, not a confirmed failure.
     */
    const surfaceStderrLine = (line: string) => {
      const trimmed = line.trim();
      const oversized = trimmed === "process_output_line_too_large";
      if (!oversized && !STARTUP_WARNING.test(trimmed) && !(get().streaming && STDERR_ERROR.test(trimmed))) return;

      const message = oversized ? t("agent.resultTooLarge") : trimmed.slice(0, 140);
      const now = Date.now();
      const last = stderrToastAt.get(message);
      if (last !== undefined && now - last < STDERR_TOAST_THROTTLE_MS) return;
      stderrToastAt.set(message, now);
      // bound the throttle map — drop entries older than the window
      for (const [k, ts] of stderrToastAt) {
        if (now - ts > STDERR_TOAST_THROTTLE_MS) stderrToastAt.delete(k);
      }
      useExtUi.getState().pushToast(message, "warning", 6000);
    };

    const preparePrompt = (message: string, images: PiImage[], before: number) => {
      const binding = getChatRecoveryTarget(taskId)?.executionBinding;
      const prompt = withDrawingContext(get().messages, before, piManagementTargetKey(binding, null),
        message, images, !imageInputIssue(taskId));
      if (prompt.message !== message && !prompt.images.length) {
        useExtUi.getState().pushToast(t("agent.drawingTextOnly"), "warning", 6000, taskId);
      }
      return prompt;
    };

    // Direct steer/follow_up commands only enqueue, even when Pi has become
    // idle in transit. Let Pi select start vs queue atomically for every send.
    const requestPrompt = (
      id: string, message: string, images: PiImage[], streamingBehavior: DeliveryMode,
      signal: AbortSignal, activityAtSend: number
    ) => client.request<InputReceipt>({
      type: "prompt", id, message, streamingBehavior,
      ...(images.length ? { images } : {}),
    }, 15_000, {
      signal,
      onTimeout: (error) => {
        // Keep the request correlated. Slow preflight is not a refusal.
        if (!get().streaming || get().waiting || promptActivityRevision !== activityAtSend) return;
        useExtUi.getState().pushToast(t("agent.piPromptAckDelayed", {
          id: error.requestId,
          seconds: String(Math.ceil((error.timeoutMs ?? 0) / 1000)),
        }), "warning", 6000);
      },
    });

    const manualCompactionBlocksInput = () => {
      if (get().compacting !== "manual" && !client.compactPending) return false;
      useExtUi.getState().pushToast(t("compaction.inProgress"), "info", 4000, taskId);
      return true;
    };

    const deliverMidTurn = async (
      kind: DeliveryMode,
      text: string,
      images?: string[]
    ): Promise<void> => {
      if (get().stopping || get().generatingImage || manualCompactionBlocksInput()) return;
      const trimmed = text.trim();
      const piImages = (images ?? [])
        .map(dataUrlToPiImage)
        .filter((x): x is PiImage => x !== null);
      if (!trimmed && piImages.length === 0) return;

      const issue = piImages.length ? imageInputIssue(taskId) : undefined;
      if (issue) {
        useExtUi.getState().pushToast(issue, "warning", 7500, taskId);
        return;
      }
      const messageId = nid();
      const prompt = preparePrompt(trimmed, piImages, get().messages.length);
      const wait = new AbortController();
      deliveryWaits.add(wait);

      // Optimistic: the bubble and the queue chip appear immediately. pi confirms
      // via `queue_update`, but nothing in the spec promises it will send one.
      set((s) => ({
        submittedRevision: s.submittedRevision + 1,
        messages: [
          ...s.messages,
          {
            id: messageId,
            role: "user" as const,
            text: trimmed,
            ...(images?.length ? { images } : {}),
            thinking: "",
            tools: [],
            streaming: false,
            delivery: kind,
            deliveryStatus: "pending",
          },
        ],
        queue: [...s.queue, { id: messageId, kind, text: trimmed, unconfirmed: true,
          ...(prompt.message !== trimmed ? { wireText: prompt.message } : {}) }],
      }));

      /** roll back the optimistic queue entry and mark the bubble undelivered */
      const reject = (detail: string) => {
        set((s) => ({
          queue: s.queue.filter((q) => q.id !== messageId),
          messages: s.messages.map((m) =>
            m.id === messageId ? { ...m, deliveryStatus: undefined, isError: true, errorText: detail } : m
          ),
        }));
        useExtUi.getState().pushToast(detail, "error", 5000);
      };

      try {
        const res = await requestPrompt(
          `prompt-${messageId}`, prompt.message, prompt.images, kind, wait.signal, promptActivityRevision
        );
        if (wait.signal.aborted) return;
        if (!res.success) {
          reject(
            res.error ||
              t(kind === "steer" ? "queue.steerFailed" : "queue.followUpFailed")
          );
        } else if (res.data?.disposition === "started" || res.data?.disposition === "handled") {
          // An ACK can arrive after agent_settled. Only live events start the spinner.
          set((s) => ({
            queue: s.queue.filter((q) => q.id !== messageId),
            messages: s.messages.map((m) => m.id === messageId
              ? { ...m, deliveryStatus: "delivered" as const } : m),
          }));
        } else if (res.data?.disposition === "queued") {
          // Never re-add an entry already consumed by a preceding queue_update.
          set((s) => ({ queue: s.queue.map((q) => q.id === messageId
            ? { ...q, unconfirmed: false } : q) }));
        }
      } catch (error) {
        if (wait.signal.aborted) return;
        reflectRequestFailure(error);
        reject(piRequestErrorText(error));
      } finally {
        deliveryWaits.delete(wait);
      }
    };

    /**
     * Issue a `prompt` request whose user bubble is already in the transcript and
     * surface the outcome. Shared by `send` (a new prompt) and `retryLast` (a re-run
     * of the prompt whose turn failed).
     *
     * `streamingBehavior` is the safety net for a state desync, and it is not
     * optional. Both callers gate on the local `streaming` mirror, but that mirror
     * is cleared by paths pi does not consider terminal: appendAssistantError
     * clears it on a model error that pi follows with compaction, and load() clears
     * it when reattaching to a detached task that is mid-turn. In every one of those
     * windows pi's own `isStreaming` is still true, and a bare `prompt` is rejected
     * outright with "Agent is already processing" — surfacing as a failed turn that
     * claims the task stopped when in fact pi never stopped and the message was
     * simply dropped. Naming the behavior makes pi queue it instead, so the worst
     * case is a message that waits rather than one that vanishes.
     *
     * `followUp` rather than `steer`: the user typed this believing the agent was
     * idle, so it is a new turn that happens to be late, not a course correction to
     * a turn they never knew was running. pi ignores the field entirely when it is
     * genuinely idle, so passing it unconditionally costs nothing on the happy path.
     */
    const dispatchPrompt = async (
      userMessageId: string,
      message: string,
      images: PiImage[]
    ): Promise<void> => {
      const issue = images.length ? imageInputIssue(taskId) : undefined;
      if (issue) {
        set(appendAssistantError(issue));
        return;
      }
      const requestId = promptRequestIds.get(userMessageId) ?? `prompt-${userMessageId}`;
      promptRequestIds.set(userMessageId, requestId);
      // Only one direct prompt wait belongs to this store. A new idle send can
      // retire an older wait whose turn already settled without an RPC ACK.
      promptWait?.abort();
      const wait = new AbortController();
      promptWait = wait;
      // A send from a stale idle view may also be queued. Keep it off the
      // visible queue unless Pi reports it there.
      // Both send and retry have already put this user bubble at the end.
      const prompt = preparePrompt(message, images, get().messages.length - 1);
      directCandidate = { id: userMessageId, kind: "followUp", text: message,
        ...(prompt.message !== message ? { wireText: prompt.message } : {}) };
      const activityAtSend = promptActivityRevision;
      try {
        const res = await requestPrompt(requestId, prompt.message, prompt.images, "followUp", wait.signal, activityAtSend);
        if (wait.signal.aborted) return;
        promptRequestIds.delete(userMessageId);
        // A NACK here is a refusal, not a failed run: pi throws only from the
        // preflight half of `prompt`, and the RPC reports exactly that half
        // (`preflightResult` gates the success/error output, and `_runAgentPrompt`
        // is awaited only after it reported success). So the turn never started
        // and the text never reached pi — saying the task "stopped with an error"
        // would describe a run that did not happen, and hide that the message
        // still needs re-sending.
        if (!res.success) set(appendAssistantError(t("agent.promptRefused"), res.error));
        else if (res.data?.disposition === "handled" && promptActivityRevision === activityAtSend) {
          // A command can separately start another run. Never settle that run here.
          set({ streaming: false, waiting: false });
        } else if (res.data?.disposition === "queued" && get().streaming) {
          const candidate = directCandidate;
          if (candidate) {
            set((s) => ({
              queue: [...s.queue, candidate],
              messages: s.messages.map((m) => m.id === userMessageId
                ? { ...m, delivery: "followUp" as const, deliveryStatus: "pending" as const } : m),
            }));
          }
        }
      } catch (error) {
        if (wait.signal.aborted) return;
        // Only a send failure, process exit, or stop is terminal here. The ACK
        // deadline above is advisory and still permits a later refusal.
        const messages = get().messages;
        if (messages[messages.length - 1]?.isError) {
          set({ streaming: false }); // banner already there, just settle the UI
        } else {
          set(appendAssistantError(piRequestErrorText(error)));
        }
        reflectRequestFailure(error);
        endFocusedRun();
      } finally {
        if (promptWait === wait) {
          promptWait = undefined;
          directCandidate = undefined;
        }
      }
    };

    /** Send a user-triggered control command and surface both NACKs and transport failures. */
    const requestControl = async (cmd: PiCommand): Promise<boolean> => {
      try {
        const response = await client.request(cmd);
        if (!response.success) {
          useExtUi.getState().pushToast(
            t("rpc.commandFailed", {
              command: cmd.type,
              error: response.error || t("agent.taskFailed"),
            }),
            "error",
            6000
          );
        }
        return response.success;
      } catch (error) {
        useExtUi.getState().pushToast(piRequestErrorText(error), "error", 6000);
        reflectRequestFailure(error);
        return false;
      }
    };

    // This request belongs to the task, but never enters Pi's prompt or control queue.
    const runImage = async (request: ImageTurnRequest, retryAt?: number) => {
      const state = get();
      if (state.streaming || state.stopping || imageRun || !request.prompt.trim()) return;
      const { prompt, images, ...options } = request;
      const controller = new AbortController();
      imageRun = controller;
      const user: ChatMessage = retryAt === undefined ? {
        id: nid(), role: "user", text: prompt, thinking: "", tools: [], streaming: false,
        imageGeneration: options, ...(images.length ? { images } : {}),
      } : state.messages[retryAt];
      const started = Date.now();
      const id = nid();
      const assistant: ChatMessage = {
        id, role: "assistant", text: "", thinking: "", streaming: true, imageGeneration: options,
        tools: [{ id: `image-${id}`, name: t("agent.draw"), status: "running", at: started }],
      };
      const finish = (result: Partial<ChatMessage>, media?: ReturnType<typeof toolMedia>) => {
        if (controller !== imageRun) return;
        imageRun = undefined;
        set((s) => ({
          generatingImage: false,
          streaming: false,
          messages: s.messages.map((m) => m.id === id ? {
            ...m, ...result, streaming: false,
            tools: [{ ...assistant.tools[0], status: media ? "done" : "error", ...media }],
          } : m),
        }));
      };
      controller.signal.addEventListener("abort", () => {
        finish({ isError: true, errorText: imageGenerationError("cancelled") });
      }, { once: true });
      set({
        submittedRevision: state.submittedRevision + 1,
        generatingImage: true, streaming: true,
        messages: [...state.messages.slice(0, retryAt), user, assistant],
        activeRetries: dropLoadingRetries(state.activeRetries),
      });
      try {
        if (controller.signal.aborted) return;
        const port = getPort("piConfiguration");
        if (!port.generateImage) throw new Error("unavailable");
        const { targetKey, ...payload } = request;
        const binding = getChatRecoveryTarget(taskId)?.executionBinding;
        // Never reroute a cached or delayed request to a different host or to local credentials.
        if ((targetKey ?? "local:") !== piManagementTargetKey(binding, null)) throw new Error("targetChanged");
        if (binding?.kind === "ssh") {
          const control = useRemoteTaskControl.getState().tasks[taskId];
          if ((control && control !== "owned") ||
              (binding.remoteTaskId && binding.expectedServerId && control !== "owned")) throw new Error("remoteUnavailable");
        }
        const urls = await port.generateImage(payload, controller.signal, binding);
        if (controller !== imageRun) return;
        const media = toolMedia({ content: urls.map(dataUrlToPiImage) }, Date.now() - started);
        if (!media.images?.length) throw new Error(urls.length ? "invalidImage" : "noImages");
        finish({}, media);
      } catch (error) {
        finish({ isError: true, errorText: imageGenerationError(error) });
      }
    };

    return {
      messages: [],
      submittedRevision: 0,
      generatingImage: false,
      generateImage: (request) => runImage(request),
      streaming: false,
      initialized: false,
      waiting: false,
      queue: [],
      stopping: false,
      withdrawn: "",
      dismissWithdrawn: () => set({ withdrawn: "" }),
      dismissCompaction: () => {
        if (get().compactionNotice?.phase !== "running") set({ compactionNotice: undefined });
      },
      compact: async (customInstructions) => {
        const s = get();
        if (s.compacting || client.compactPending || s.streaming || s.stopping || s.generatingImage) return;
        const run: CompactionNotice = { phase: "running", reason: "manual", startedAt: Date.now(), customInstructions };
        set({ compacting: "manual", compactionNotice: run });
        try {
          const response = await client.request(
            customInstructions ? { type: "compact", customInstructions } : { type: "compact" }, 60_000,
          );
          if (response.success) finishCompaction(run, "success", response.data);
          else if (response.error === "Compaction cancelled") finishCompaction(run, "cancelled");
          else finishCompaction(run, "failed", undefined, response.error);
        } catch (error) {
          finishCompaction(run, "failed", undefined, piRequestErrorText(error));
        }
      },
      activeRetries: new Map(),

      dispose: () => {
        lifecycle++;
        set({ compacting: undefined, compactionNotice: undefined });
        discardImage();
        cancelPromptWaits();
        unsubscribeExtUi?.();
        unsubscribeExtUi = undefined;
      },

      init: () => {
        if (get().initialized) return;
        set({ initialized: true });
        let activeRunStarted = false;
        let activeRunHadOutput = false;
        // Intermediate messages and tool calls can end long before the run settles.
        let replyReady = false;

        /**
         * Open (or keep) the assistant bubble that inbound content belongs to.
         *
         * Also asserts the store-level `streaming` flag, because assistant content is
         * proof of a live turn and it is not always preceded by an `agent_start` we
         * saw. Reattaching to a detached task is the case that matters: the turn began
         * before the attach cursor, so the only evidence pi is mid-turn is the content
         * itself. Without this the composer stays unlocked for the rest of the turn
         * while tokens visibly stream into the transcript.
         *
         * Safe against ordering: pi emits `agent_settled` from the `finally` of the
         * agent run, i.e. strictly after all content for that run, so a late event
         * cannot resurrect a settled turn.
         */
        const ensureAssistant = () => {
          promptActivityRevision += 1;
          set((s) => {
            // A pending user bubble may now be the last row. The active
            // assistant still owns all deltas and the final block snapshot.
            let at = s.messages.length - 1;
            while (at >= 0 && s.messages[at].delivery) at--;
            const last = s.messages[at];
            if (last?.role === "assistant" && last.streaming) {
              return s.streaming ? {} : { streaming: true };
            }
            const messages = [...s.messages];
            let insert = messages.length;
            while (insert > 0 && messages[insert - 1].deliveryStatus === "pending") insert--;
            messages.splice(insert, 0, {
              id: nid(), role: "assistant", text: "", thinking: "", tools: [], streaming: true,
            });
            return { streaming: true, messages };
          });
        };

        client.on("agent_start", () => {
          promptActivityRevision += 1;
          pendingLength = undefined;
          activeRunStarted = true;
          replyReady = false;
          activeRunHadOutput = false;
          set({ streaming: true });
        });
        client.on("message_start", (e) => {
          if (e.type !== "message_start") return;
          const role = (e.message as { role?: string } | undefined)?.role;
          // A real user message starts a new response boundary. Merely typing
          // a queued message (or running a local extension command) does not.
          if (role === "user") {
            set((s) => ({ messages: patchLastAssistant(s.messages, (m) =>
              m.streaming ? { ...m, streaming: false } : m) }));
            return;
          }
          if (role && role !== "assistant") return;
          pendingLength = undefined;
          replyReady = false;
          ensureAssistant();
        });

        // ── pi error / crash surfacing ──
        // Per the upstream RPC spec every *protocol* error arrives on stdout as a
        // JSONL event (response.error / extension_error / auto_retry_* /
        // compaction_end / message_update type="error"). stderr carries no defined
        // semantics, so it is a diagnostic fallback only: buffered to enrich crash
        // messages, plus a throttled warning toast for error-looking lines so a
        // still-alive pi complaining on stderr is not completely invisible.
        client.onStderr((line) => {
          pendingStderr += line + "\n";
          if (pendingStderr.length > 8000) pendingStderr = pendingStderr.slice(-8000);
          surfaceStderrLine(line);
        });

        client.onExit((code, exit) => {
          finishCompaction(get().compactionNotice, get().stopping ? "cancelled" : "failed");
          if (imageRun) return;
          lifecycle++;
          cancelPromptWaits();
          set((s) => ({
            stopping: false,
            compacting: undefined,
            queue: [],
            messages: finishQueued(s.messages, s.queue, "unknown"),
          }));
          const s = get();
          if (!s.streaming) return; // not mid-run: a normal exit, ignore
          // Read once, before any await: the same target decides the message and
          // whether auto-reconnect is allowed at all.
          const recoveryTarget = getChatRecoveryTarget(taskId);
          // What exited is the local `ssh` child, not the remote pi. Under a
          // partition the remote pi can still be alive and holding the session
          // file, so this exit says nothing about remote state.
          const binding = recoveryTarget?.executionBinding;
          const isRemote = binding?.kind === "ssh";
          if (isRemote && binding.remoteTaskId && exit.detachReason !== "taskExited") {
            // The chat and the replay cursor form a checkpoint. Keep the
            // in-progress assistant bubble so subsequent deltas append to it.
            pendingStderr = "";
            endFocusedRun();
            piStore().setState({ status: "disconnected" });
            return;
          }
          if (isRemote && exit.detachReason === "taskExited" && code === 0) {
            set((state) => ({
              streaming: false,
              waiting: false,
              queue: [],
              messages: state.messages.map((message) => message.streaming ? { ...message, streaming: false } : message),
            }));
            endFocusedRun();
            return;
          }
          const stderr = pendingStderr.trim();
          let summary: string;
          let detail = "";
          if (stderr) {
            summary = t("agent.taskFailed");
            detail = stderr.slice(-2000);
          } else if (typeof code === "number") {
            summary = t("agent.piExited", { code: String(code) });
          } else {
            summary = t("agent.piExitedUnknown");
          }
          if (isRemote && exit.detachReason !== "taskExited") {
            const hint = t("remoteAgent.target.statusUnknown");
            detail = detail ? `${detail}\n\n${hint}` : hint;
          }
          endFocusedRun();
          piStore().setState({ status: "disconnected" });
          set(appendAssistantError(summary, detail));
          pendingStderr = "";
          const { notificationSettings } = useUI.getState();
          if (notificationSettings.enabled && getActiveTaskId() !== taskId) {
            showNotification(t("agent.taskFailedTitle"), {
              body: (detail ? `${summary} ${detail}` : summary).slice(0, 120),
            });
          }

          // Auto-reconnect is LOCAL-ONLY, deliberately.
          //
          // Locally, an exit means pi is gone, so resuming `sessionPath` is safe
          // and saves the user a restart. Remotely it means only that the *ssh*
          // child ended: the launcher kills pi by forwarding SIGHUP, which needs
          // sshd to notice the dead peer first. Under a partition that can lag
          // far behind this handler, so reconnecting here would start a second
          // remote pi against the session file the first one still owns — the
          // exact two-processes-one-file hazard the local path avoids by
          // resolving `resumePath` per task.
          //
          // Until a remote task has an identity and a confirmable state, the
          // honest behaviour is to stop and say so. The error detail above
          // already carries `remoteAgent.target.statusUnknown`; recovery is the
          // user's explicit call via restart.
          if (!isRemote) {
            setTimeout(() => {
              if (piStore().getState().status !== "disconnected") return; // already reconnected
              void (async () => {
                try {
                  // This task's own session — a background task must not be
                  // reconnected against the focused conversation's session file.
                  const target = getChatRecoveryTarget(taskId);
                  if (!target) return;
                  useExtUi.getState().pushToast(t("agent.reconnecting"), "info", 4000);
                  await piStore().getState().connect({
                    cwd: target.cwd,
                    resumePath: target.resumePath,
                    executionBinding: target.executionBinding,
                  });
                } catch {
                  // auto-reconnect failed — user will need to restart manually
                }
              })();
            }, 3000);
          }
        });

        client.on("message_update", (e: PiEvent) => {
          if (e.type !== "message_update") return;
          const ev: AssistantMessageEvent = e.assistantMessageEvent;
          if (!ev) return;

          // Model-layer failure — the main channel for provider errors that pi does
          // not retry. It carries no `delta`, so it must be handled before the
          // delta guard below or it is silently dropped.
          if (ev.type === "error") {
            const reason = typeof ev.reason === "string" ? ev.reason : "error";
            if (reason === "aborted") {
              // user interrupt, not a failure — just settle the stream
              set((s) => ({
                streaming: false,
                messages: s.messages.map((m) => ({ ...m, streaming: false })),
              }));
              return;
            }
            const extra =
              typeof ev.message === "string"
                ? formatUpstreamError(ev.message)
                : typeof ev.error === "string"
                  ? formatUpstreamError(ev.error)
                  : "";
            activeRunHadOutput = true;
            set(appendAssistantError(modelErrorSummary(reason), extra));
            endFocusedRun();
            return;
          }

          // Responses-compatible providers are allowed to send only the complete
          // block on *_end. Replace (rather than append) so a provider that also
          // emitted deltas cannot duplicate its final text.
          if (
            (ev.type === "text_end" || ev.type === "thinking_end") &&
            typeof ev.content === "string"
          ) {
            if (ev.content.length > 0) {
              activeRunHadOutput = true;
              replyReady = true;
            }
            ensureAssistant();
            set((s) => ({
              messages: patchLastAssistant(s.messages, (m) =>
                ev.type === "thinking_end"
                  ? { ...m, thinking: ev.content as string }
                  : { ...m, text: ev.content as string }
              ),
            }));
            return;
          }

          if (!ev.delta) return;
          if (ev.type === "text_delta" || ev.type === "thinking_delta") replyReady = true;
          activeRunHadOutput = true;
          ensureAssistant();
          set((s) => ({
            messages: patchLastAssistant(s.messages, (m) =>
              ev.type === "thinking_delta"
                ? { ...m, thinking: m.thinking + ev.delta }
                : ev.type === "text_delta"
                  ? { ...m, text: m.text + ev.delta }
                  : m
            ),
          }));
        });

        client.on("message_end", (e: PiEvent) => {
          if (e.type !== "message_end") return;
          const role = (e.message as { role?: string } | undefined)?.role;
          if (role && role !== "assistant" && role !== "toolResult") return;
          const providerError = assistantMessageError(e.message);
          if (providerError) {
            activeRunHadOutput = true;
            const last = get().messages[get().messages.length - 1];
            if (!last?.isError) {
              set(appendAssistantError(providerError.summary, providerError.detail));
            }
            endFocusedRun();
            return;
          }

          const snapshot = e.message as { stopReason?: string } | undefined;
          if (role === "assistant") {
            const kind = outputTruncation(snapshot);
            pendingLength = kind && { kind };
            if (kind) {
              ensureAssistant();
              replyReady = false;
            }
          }
          if (snapshot?.stopReason === "aborted" || snapshot?.stopReason === "toolUse") {
            replyReady = false;
          }
          set((s) => ({
            messages: patchLastAssistant(s.messages, (m) => ({ ...m, streaming: false })),
          }));
        });

        client.on("tool_execution_start", (e: PiEvent) => {
          if (e.type !== "tool_execution_start") return;
          replyReady = false;
          activeRunHadOutput = true;
          ensureAssistant();
          set((s) => ({
            messages: patchLastAssistant(s.messages, (m) => ({
              ...m,
              tools: [
                ...m.tools,
                {
                  id: e.toolCallId,
                  name: e.toolName,
                  args: e.args,
                  status: "running" as const,
                  at: Date.now(),
                },
              ],
            })),
          }));
        });

        client.on("tool_execution_end", (e: PiEvent) => {
          if (e.type !== "tool_execution_end") return;
          set((s) => ({
            messages: s.messages.map((m) => ({
              ...m,
              tools: m.tools.map((t) =>
                t.id === e.toolCallId
                  ? {
                      ...t,
                      status: e.isError ? ("error" as const) : ("done" as const),
                      ...toolMedia(e.result, e.durationMs),
                    }
                  : t
              ),
            })),
          }));
        });

        client.on("agent_settled", (e) => {
          if (imageRun) return;
          const aborted = e.type === "agent_settled" && e.aborted;
          const { streaming, stopping, messages } = get();
          if (get().compacting !== "manual") {
            finishCompaction(get().compactionNotice, aborted || stopping ? "cancelled" : "failed");
          }
          const finished = !aborted && !stopping && streaming;
          const truncated = finished && pendingLength;
          pendingLength = undefined;
          const emptyTerminal = finished && activeRunStarted && !activeRunHadOutput;
          const last = messages[messages.length - 1];
          const notify = finished && !truncated && replyReady && last?.role === "assistant" &&
            !last.isError && useUI.getState().notificationSettings.enabled;
          replyReady = false;
          set((s) => {
            const common = {
              streaming: false,
              compacting: s.compacting === "manual" ? s.compacting : undefined,
              waiting: false,
              queue: [],
              // Same for a retry pi never closed with `auto_retry_end`: the turn is
              // over, so the row must not keep spinning with a live Stop button.
              activeRetries: dropLoadingRetries(s.activeRetries),
            };
            const messages = finishQueued(s.messages, s.queue, "unknown");
            if (truncated) {
              return {
                ...common,
                messages: patchLastAssistant(messages, (m) => ({
                  ...m,
                  streaming: false,
                  truncated: truncated.kind,
                  isError: true,
                  errorText: t(truncated.kind === "short" ? "agent.outputBudgetLow" : "agent.outputTruncated"),
                  errorDetail: truncated.detail,
                })),
              };
            }
            if (emptyTerminal) {
              return {
                ...common,
                ...appendAssistantError(t("agent.emptyResponse"))({ ...s, messages }),
              };
            }
            return {
              ...common,
              messages: messages.map((m) => ({ ...m, streaming: false })),
            };
          });
          activeRunStarted = false;
          activeRunHadOutput = false;

          if (notify) {
            const title = getSessionTitle(taskId).trim() || t("session.untitled");
            const text = last.text.trim();
            // Keep the native JSON payload valid if the cutoff falls inside an emoji.
            const preview = text.length > 60 ? text.slice(0, 60).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
            showNotification(t("agent.backgroundDoneTitle", { title }), {
              notifyWhenVisible: true,
              body: preview || t("agent.backgroundDoneBody"),
              onClick: () => {
                void restoreFromTray();
                focusSession(taskId);
              },
            });
          }
        });

        client.on("queue_update", (e: PiEvent) => {
          if (e.type !== "queue_update") return;
          set((s) => {
            const candidate = directCandidate;
            const queue = reconcileQueue(s.queue, qid, e.steering, e.followUp, candidate);
            let messages = s.messages;
            if (candidate && queue.some((q) => q.id === candidate.id)) {
              directCandidate = undefined;
              messages = messages.map((m) => m.id === candidate.id
                ? { ...m, delivery: "followUp", deliveryStatus: "pending" } : m);
            }
            const pending = new Set(queue.map((q) => q.id));
            const removed = s.queue.filter((q) => !pending.has(q.id));
            // clear_queue publishes an empty snapshot before returning the
            // actual withdrawn messages. Only the receipt proves withdrawal.
            return { queue, messages: finishQueued(messages, removed, s.stopping ? "unknown" : "delivered") };
          });
        });

        /* Waiting on the user: an extension asked for approval/input mid-turn —
           the amber "needs attention" state.

           Derived from the sheet's own queue rather than from pi events. There
           is no inbound `extension_ui_response`: that type belongs to
           `PiCommand` (what *we* write to stdin), so the listener that used to
           clear this flag could never fire and the amber state only ever went
           away when the turn ended. The queue is the real lifecycle — the entry
           is removed exactly when pi has been answered. */
        unsubscribeExtUi = useExtUi.subscribe((s) => {
          const pending = s.queue.some(
            (q) => q.taskId === taskId && MODAL_METHODS.has(q.method)
          );
          if (get().waiting !== pending) set({ waiting: pending });
        });

        // This is the real channel for transient provider failures (429 / 5xx /
        // overloaded / token limits) — `errorMessage` carries the upstream text.
        client.on("auto_retry_start", (e: PiEvent) => {
          if (e.type !== "auto_retry_start") return;
          replyReady = false;
          const prev = get().activeRetries.get(RETRY_ID);
          const live = prev?.status === "loading" ? prev : undefined;
          // Retries are sequential, so they share one row. pi also restarts the
          // attempt counter for every request it retries — a provider that keeps
          // rate-limiting sends 1/3, 2/3, 1/3, 2/3, … — so count those rounds
          // instead of stacking a banner per attempt.
          get().addRetry(RETRY_ID, {
            attempt: e.attempt,
            maxAttempts: e.maxAttempts,
            status: "loading",
            scope: "request",
            rounds: live ? (live.rounds ?? 1) + (e.attempt <= live.attempt ? 1 : 0) : 1,
            ...(e.errorMessage ? { reason: formatUpstreamError(e.errorMessage) } : {}),
          });
        });

        // Summarization uses a separate retry loop from assistant turns. Pi exposes
        // the triggering provider error only on `summarization_retry_scheduled`, so
        // dropping these events made compaction/branch-summary stalls look idle.
        client.on("summarization_retry_scheduled", (e: PiEvent) => {
          if (e.type !== "summarization_retry_scheduled") return;
          get().addRetry(SUMMARY_RETRY_ID, {
            attempt: e.attempt,
            maxAttempts: e.maxAttempts,
            status: "loading",
            scope: "summarization",
            ...(e.errorMessage
              ? { reason: formatUpstreamError(e.errorMessage) }
              : {}),
          });
        });

        client.on("summarization_retry_attempt_start", (e: PiEvent) => {
          if (e.type !== "summarization_retry_attempt_start") return;
          const retry = get().activeRetries.get(SUMMARY_RETRY_ID);
          if (!retry) return;
          get().updateRetry(SUMMARY_RETRY_ID, {
            scope: "summarization",
            ...(e.source ? { reason: retry.reason || e.source } : {}),
          });
        });

        client.on("summarization_retry_finished", (e: PiEvent) => {
          if (e.type !== "summarization_retry_finished") return;
          if (!get().activeRetries.has(SUMMARY_RETRY_ID)) return;
          get().removeRetry(SUMMARY_RETRY_ID);
          if (!get().compacting) useExtUi.getState().pushToast(t("summarization.finished"), "info", 3500);
        });

        client.on("compaction_start", (e) => {
          if (e.type !== "compaction_start" || get().compacting) return;
          set({
            compacting: e.reason,
            compactionNotice: { phase: "running", reason: e.reason, startedAt: Date.now() },
          });
        });

        client.on("compaction_end", (e: PiEvent) => {
          if (e.type !== "compaction_end") return;
          const run = get().compactionNotice;
          if (run?.phase !== "running" || (e.reason && run.reason !== e.reason)) return;
          const phase = e.aborted ? "cancelled" : e.errorMessage || !e.result ? "failed" : "success";
          finishCompaction(run, phase, e.result, e.errorMessage);
          if (run.reason !== "manual" && !e.willRetry && pendingLength && (e.errorMessage || e.aborted)) {
            pendingLength.detail = e.errorMessage ? formatUpstreamError(e.errorMessage) : t("compaction.aborted");
          }
        });

        client.on("auto_retry_end", (e: PiEvent) => {
          if (e.type !== "auto_retry_end") return;
          // One slot, so this resolves the row the attempts have been updating.
          const retry = get().activeRetries.get(RETRY_ID);
          const finalError = e.finalError
            ? formatUpstreamError(e.finalError)
            : retry?.reason;

          if (retry) {
            get().updateRetry(RETRY_ID, {
              status: e.success ? "success" : "error",
              attempt: e.attempt,
              // keep the auto_retry_start trigger text when pi sends no
              // finalError, otherwise the banner loses its only error detail
              ...(finalError ? { reason: finalError } : {}),
            });
          }

          // The retry banner disappears after five seconds. A terminal provider
          // failure must also live in the transcript, otherwise the user loses the
          // upstream error as soon as that transient status row is gone.
          if (!e.success && get().streaming && !imageRun) {
            set(appendAssistantError(t("retry.exhausted"), finalError));
            endFocusedRun();
          }
        });
      },

      send: async (text, images) => {
        if (get().stopping || get().generatingImage || manualCompactionBlocksInput()) return;
        const trimmed = text.trim();
        const piImages = (images ?? [])
          .map(dataUrlToPiImage)
          .filter((x): x is PiImage => x !== null);
        if (!trimmed && piImages.length === 0) return;

        // Palette and zen-mode sends default to steering a live turn.
        if (get().streaming) {
          return deliverMidTurn("steer", trimmed, images);
        }

        // Fast feedback when pi isn't connected at all — don't leave the user blind.
        const piStatus = piStore().getState().status;
        const piUsable = piStatus === "ready" || piStatus === "running";
        if (!piUsable) {
          set((s) => ({
            submittedRevision: s.submittedRevision + 1,
            messages: [
              ...s.messages,
              {
                id: nid(),
                role: "user" as const,
                text: trimmed,
                ...(images?.length ? { images } : {}),
                thinking: "",
                tools: [],
                streaming: false,
              },
              {
                id: nid(),
                role: "assistant" as const,
                text: "",
                thinking: "",
                tools: [],
                streaming: false,
                isError: true,
                errorText: t("agent.piUnavailable"),
              },
            ],
          }));
          return;
        }

        const userMessageId = nid();
        set((s) => ({
          submittedRevision: s.submittedRevision + 1,
          messages: [
            ...s.messages,
            {
              id: userMessageId,
              role: "user" as const,
              text: trimmed,
              ...(images?.length ? { images } : {}),
              thinking: "",
              tools: [],
              streaming: false,
            },
          ],
          streaming: true,
        }));

        await dispatchPrompt(userMessageId, trimmed, piImages);
      },

      retryLast: async () => {
        const s = get();
        if (s.streaming || s.stopping || manualCompactionBlocksInput()) return;

        // The prompt to re-run is the last user message; everything after it is the
        // failed turn, which this retry replaces. pi has no `regenerate` command, so
        // this is a fresh `prompt` — the transcript just doesn't grow a duplicate
        // user bubble for it.
        let at = -1;
        for (let i = s.messages.length - 1; i >= 0; i--) {
          if (s.messages[i].role === "user") {
            at = i;
            break;
          }
        }
        if (at === -1) return;

        const source = s.messages[at];
        if (source.imageGeneration) {
          return runImage({ ...source.imageGeneration, prompt: source.text, images: source.images ?? [] }, at);
        }
        const trimmed = source.text.trim();
        const piImages = (source.images ?? [])
          .map(dataUrlToPiImage)
          .filter((x): x is PiImage => x !== null);
        if (!trimmed && piImages.length === 0) return;

        const kept = s.messages.slice(0, at + 1);
        const piStatus = piStore().getState().status;
        if (piStatus !== "ready" && piStatus !== "running") {
          set({ submittedRevision: s.submittedRevision + 1, messages: kept, activeRetries: dropLoadingRetries(s.activeRetries) });
          set(appendAssistantError(t("agent.piUnavailable")));
          return;
        }

        set({
          submittedRevision: s.submittedRevision + 1,
          messages: kept,
          streaming: true,
          activeRetries: dropLoadingRetries(s.activeRetries),
        });

        await dispatchPrompt(source.id, trimmed, piImages);
      },

      steer: (text, images) => deliverMidTurn("steer", text, images),

      followUp: (text, images) => deliverMidTurn("followUp", text, images),

      abort: async () => {
        if (imageRun) {
          imageRun.abort();
          return;
        }
        const s = get();
        if (s.stopping) return;
        const generation = lifecycle;
        set({ stopping: true });
        cancelPromptWaits();
        // Do not wait indefinitely on an old CLI, or abort a different session after a switch.
        try {
          const result = await client.request<{ steering?: unknown[]; followUp?: unknown[] }>({ type: "clear_queue" }, 2000);
          if (generation !== lifecycle) return;
          if (!result.success) throw new Error(result.error || t("agent.taskFailed"));
          const { steering, followUp } = result.data ?? {};
          const returned = reconcileQueue(s.queue, qid,
            Array.isArray(steering) ? steering : [], Array.isArray(followUp) ? followUp : []
          ).filter((q) => !q.unconfirmed);
          set((st) => ({
            queue: [],
            messages: finishQueued(finishQueued(st.messages, s.queue, "unknown"), returned, "withdrawn"),
            withdrawn: [st.withdrawn, ...returned.map((q) => q.text)].filter((text) => text.trim()).join("\n\n"),
          }));
        } catch (error) {
          if (generation !== lifecycle) return;
          useExtUi.getState().pushToast(t("rpc.commandFailed", { command: "clear_queue", error: String(error) }), "warning", 6000);
        }
        const stopping = requestControl({ type: "abort" });

        // Two side-channels `abort` does not reach on its own: a retry waiting out
        // its backoff, and a bash tool that is already running in a child process.
        const retrying = [...s.activeRetries.values()].some((r) => r.status === "loading");
        if (retrying) void requestControl({ type: "abort_retry" });
        const bashRunning = s.messages.some((m) =>
          m.tools.some((tl) => tl.status === "running" && /^(bash|shell)$/i.test(tl.name))
        );
        if (bashRunning) void requestControl({ type: "abort_bash" });

        const stopped = await stopping;
        if (generation !== lifecycle) return;
        if (!stopped) { set({ stopping: false }); return; }
        finishCompaction(s.compactionNotice, "cancelled");
        set((st) => ({
          stopping: false,
          compacting: undefined,
          streaming: false,
          waiting: false,
          queue: [],
          activeRetries: dropLoadingRetries(st.activeRetries),
          messages: finishQueued(st.messages, st.queue, "unknown").map((m) => ({ ...m, streaming: false })),
        }));
      },

      clear: () => {
        lifecycle++;
        discardImage();
        cancelPromptWaits();
        promptRequestIds.clear();
        set({
          messages: [], streaming: false, compacting: undefined, compactionNotice: undefined,
          activeRetries: new Map(), generatingImage: false, stopping: false, withdrawn: "", waiting: false, queue: [],
        });
      },

      load: (messages) => {
        lifecycle++;
        discardImage();
        cancelPromptWaits();
        promptRequestIds.clear();
        // continue the id sequence past loaded ids so new messages never collide
        for (const m of messages) {
          const n = Number(m.id.replace(/^msg-/, ""));
          if (Number.isFinite(n) && n >= seq) seq = n + 1;
        }
        set({
          streaming: false,
          compacting: undefined,
          compactionNotice: undefined,
          activeRetries: new Map(),
          generatingImage: false,
          stopping: false, withdrawn: "",
          waiting: false,
          queue: [],
          messages: messages.map((m) => ({
            ...m,
            streaming: false,
            ...(m.deliveryStatus === "pending" ? { deliveryStatus: "unknown" as const } : {}),
            ...(m.imageGeneration && m.streaming ? { isError: true, errorText: imageGenerationError("cancelled") } : {}),
            tools: (m.tools ?? []).map((t) =>
              t.status === "running" ? { ...t, status: m.imageGeneration ? "error" as const : "done" as const } : t
            ),
          })),
        });
      },

      clearQueue: () => {
        set((s) => ({ queue: [], messages: finishQueued(s.messages, s.queue, "unknown") }));
      },

      addRetry: (id, state) => {
        set((s) => {
          const newRetries = new Map(s.activeRetries);
          newRetries.set(id, state);
          return { activeRetries: newRetries };
        });
      },

      updateRetry: (id, updates) => {
        set((s) => {
          const newRetries = new Map(s.activeRetries);
          const existing = newRetries.get(id);
          if (existing) {
            newRetries.set(id, { ...existing, ...updates });
          }
          return { activeRetries: newRetries };
        });
      },

      removeRetry: (id) => {
        set((s) => {
          const newRetries = new Map(s.activeRetries);
          newRetries.delete(id);
          return { activeRetries: newRetries };
        });
      },
    };
  });
}

const chatStores = new Map<string, ChatStoreApi>();

export function getChatStore(taskId: string): ChatStoreApi {
  const key = taskId.trim() || DEFAULT_TASK_ID;
  let store = chatStores.get(key);
  if (!store) {
    store = createChatStore(key);
    chatStores.set(key, store);
  }
  return store;
}

/** Drop one per-task chat store when its Pi client is reclaimed. */
export function clearChatStore(taskId: string): void {
  const key = taskId.trim() || DEFAULT_TASK_ID;
  chatStores.get(key)?.getState().dispose();
  chatStores.delete(key);
}

/** Drop every per-task chat store (used when switching projects). */
export function clearChatStores(): void {
  for (const store of chatStores.values()) store.getState().dispose();
  chatStores.clear();
}

function activeChatStore(): ChatStoreApi {
  return getChatStore(getActiveTaskId());
}

function useChatHook(selector?: any, equalityFn?: any): any {
  const taskId = useTaskContext((s) => s.activeTaskId);
  return (getChatStore(taskId) as any)(selector, equalityFn);
}

/**
 * Zustand-compatible facade over the currently focused task's chat store. Using
 * it as a hook re-subscribes when the active conversation switches.
 */
export const useChat = Object.assign(useChatHook, {
  getState: () => activeChatStore().getState(),
  setState: (partial: any, replace?: any) => activeChatStore().setState(partial, replace),
  subscribe: (listener: any, selector?: any, equalityFn?: any, options?: any) =>
    (activeChatStore() as any).subscribe(listener, selector, equalityFn, options),
  getInitialState: () => activeChatStore().getInitialState(),
}) as unknown as ChatStoreApi;

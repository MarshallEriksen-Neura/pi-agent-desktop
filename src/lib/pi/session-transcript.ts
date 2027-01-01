import type { ChatMessage, ChatToolCall } from "./chat";
import { diffStatFromResult } from "./diff-stat";
import { toolMedia } from "./tool-media";
import { outputTruncation } from "./protocol";

/**
 * Structural subset of Pi 0.84's exported SessionEntry types used at the RPC
 * boundary. Keeping this decoder structural lets the desktop tolerate new
 * metadata entry kinds without maintaining a second JSONL schema.
 */
export interface PiSessionEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: unknown;
  [key: string]: unknown;
}

export interface PiEntriesSnapshot {
  entries: PiSessionEntry[];
  leafId: string | null;
}

// The real Pi entry ID is required by fork and must reach the persistent cache.
// A symbol survives the chat store's object spreads, but not JSON serialization:
// a new store can safely start its own msg-* counter after loading native IDs.
const rowKey = Symbol("transcriptRowKey");
type DisplayMessage = ChatMessage & { [rowKey]?: string };

export function transcriptRowKey(message: DisplayMessage): string {
  return message[rowKey] ?? message.id;
}

function matchesProvisionalRow(old: ChatMessage, next: ChatMessage): boolean {
  if (!/^msg-\d+$/.test(old.id) || old.role !== next.role || old.imageGeneration || next.imageGeneration ||
      old.deliveryStatus === "pending" || old.deliveryStatus === "withdrawn") return false;
  const tools = next.tools ?? [];
  if ((old.tools?.length ?? 0) !== tools.length) return false;
  if (tools.length) {
    return tools.every((tool, i) => tool.id === old.tools[i].id && tool.name === old.tools[i].name);
  }
  return old.text === next.text && (old.thinking ?? "") === next.thinking &&
    (old.images?.length ?? 0) === (next.images?.length ?? 0) &&
    (old.images ?? []).every((image, i) => image === next.images?.[i]);
}

/** Reconcile the displayed and authoritative projections of ONE task. Compare
 * users in order, not by searching for prompt text (e.g. repeated "continue").
 * Pi can split assistant output differently; restart alignment at the next user.
 * Only the rendering key carries over, never stale text, status or tool data. */
export function preserveTranscriptRowKeys(next: ChatMessage[], previous: ChatMessage[]): ChatMessage[] {
  if (!previous.length || !next.length) return next;
  const previousById = new Map(previous.map((message) => [message.id, message]));
  const taken = new Set(next.map((message) => message.id));
  let cursor = 0;
  let aligned = true;
  return next.map((message): DisplayMessage => {
    if (message.role === "user") {
      while (cursor < previous.length && previous[cursor].role !== "user") cursor++;
    }
    const candidate = previous[cursor];
    const exact = previousById.get(message.id);
    const paired = candidate && candidate.role === message.role;
    if (paired) cursor++;
    const matches = paired && (candidate.id === message.id || matchesProvisionalRow(candidate, message));
    if (message.role === "user" && !matches) aligned = false;
    const old = exact ?? (aligned && matches ? candidate : undefined);
    if (!old || old.role !== message.role) return message;
    const key = transcriptRowKey(old);
    if (taken.has(key)) return message;
    taken.add(key);
    return { ...message, [rowKey]: key };
  });
}

const SUPPORTED_NATIVE_SESSION_VERSION = 3;

/**
 * Build the same structural snapshot returned by Pi's `get_entries` directly
 * from a persisted native JSONL file. The fast path is deliberately limited to
 * the session format version we have audited; older/newer formats fall back to
 * Pi RPC so Pi remains the compatibility authority.
 */
export function nativeSnapshotFromJsonl(raw: string): PiEntriesSnapshot {
  const entries: PiSessionEntry[] = [];
  let leafId: string | null = null;
  let sawHeader = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const entry = JSON.parse(line) as PiSessionEntry;
    if (!entry || typeof entry !== "object" || typeof entry.type !== "string") continue;
    if (entry.type === "session") {
      const version = record(entry)?.version;
      if (version !== SUPPORTED_NATIVE_SESSION_VERSION) {
        throw new SessionTranscriptError(
          `Unsupported native Pi session version ${String(version)}; falling back to Pi RPC`
        );
      }
      sawHeader = true;
      continue;
    }
    entries.push(entry);
    if (typeof entry.id === "string" && entry.id.length > 0) {
      // Mirrors SessionManager._buildIndex(): the latest non-session entry in
      // append order is the current leaf, regardless of entry kind.
      leafId = entry.id;
    }
  }

  if (!sawHeader) {
    throw new SessionTranscriptError("Native Pi session has no valid session header");
  }

  return { entries, leafId };
}

export class SessionTranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionTranscriptError";
  }
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}


/** Resolve exactly the active Pi branch selected by get_entries.leafId. */
export function activeSessionBranch(snapshot: PiEntriesSnapshot): PiSessionEntry[] {
  const entries = snapshot.entries.filter((entry) => entry.type !== "session");
  if (snapshot.leafId === null) return [];

  const byId = new Map<string, PiSessionEntry>();
  for (const entry of entries) {
    if (typeof entry.id !== "string" || entry.id.length === 0) continue;
    if (byId.has(entry.id)) {
      throw new SessionTranscriptError(`Pi session contains duplicate entry id ${entry.id}`);
    }
    byId.set(entry.id, entry);
  }

  const path: PiSessionEntry[] = [];
  const visited = new Set<string>();
  let cursor: string | null = snapshot.leafId;
  while (cursor !== null) {
    if (visited.has(cursor)) {
      throw new SessionTranscriptError(`Pi session branch contains a cycle at ${cursor}`);
    }
    visited.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) {
      throw new SessionTranscriptError(`Pi session branch references missing entry ${cursor}`);
    }
    path.push(entry);
    cursor = typeof entry.parentId === "string" ? entry.parentId : null;
  }
  path.reverse();
  return path;
}

function contentBlocks(message: UnknownRecord): unknown[] {
  if (Array.isArray(message.content)) return message.content;
  if (typeof message.content === "string") {
    return [{ type: "text", text: message.content }];
  }
  return [];
}

function textAndImages(message: UnknownRecord): { text: string; images?: string[] } {
  const texts: string[] = [];
  const images: string[] = [];
  for (const rawBlock of contentBlocks(message)) {
    const block = record(rawBlock);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      images.push(`data:${block.mimeType};base64,${block.data}`);
    }
  }
  return { text: texts.join("\n"), ...(images.length > 0 ? { images } : {}) };
}

function assistantParts(message: UnknownRecord): {
  text: string;
  thinking?: string;
  tools?: ChatToolCall[];
} {
  const texts: string[] = [];
  const thoughts: string[] = [];
  const tools: ChatToolCall[] = [];
  for (const rawBlock of contentBlocks(message)) {
    const block = record(rawBlock);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      thoughts.push(block.thinking);
    } else if (
      block.type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      tools.push({
        id: block.id,
        name: block.name,
        args: record(block.arguments) ?? undefined,
        status: "running",
      });
    }
  }
  return {
    text: texts.join("\n"),
    ...(thoughts.length > 0 ? { thinking: thoughts.join("\n") } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/**
 * Convert Pi's native active branch to the desktop display/cache model.
 * Compaction, branch_summary, labels and model/settings entries are branch
 * metadata; original message entries remain on the branch and are what the UI
 * renders. Tool-result messages resolve tool calls on their assistant bubble.
 */
export function sessionEntriesToChatMessages(snapshot: PiEntriesSnapshot): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const tools = new Map<string, ChatToolCall>();
  let lastLimit: ChatMessage["truncated"];

  for (const entry of activeSessionBranch(snapshot)) {
    // A context_edit can omit a failed attempt without recovering it.
    if (entry.type === "compaction") lastLimit = undefined;
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    if (!message) {
      throw new SessionTranscriptError(`Pi message entry ${entry.id} has no valid message payload`);
    }
    const role = str(message.role);

    if (role === "system") continue;
    if (role === "user") {
      const content = textAndImages(message);
      messages.push({
        id: entry.id as string,
        role: "user",
        text: content.text,
        images: content.images,
        thinking: "",
        tools: [],
        streaming: false,
      });
      continue;
    }

    if (role === "assistant") {
      lastLimit = outputTruncation(message);
      const parts = assistantParts(message);
      const stopReason = str(message.stopReason);
      const errorMessage = str(message.errorMessage);
      const chatMessage: ChatMessage = {
        id: entry.id as string,
        role: "assistant",
        text: parts.text,
        thinking: parts.thinking ?? "",
        tools: parts.tools ?? [],
        streaming: false,
        isError: stopReason === "error" || Boolean(errorMessage),
        errorText: errorMessage,
      };
      messages.push(chatMessage);
      for (const call of parts.tools ?? []) {
        tools.set(call.id, call);
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = str(message.toolCallId);
      if (!toolCallId) {
        throw new SessionTranscriptError(`Pi tool result entry ${entry.id} has no toolCallId`);
      }
      const pending = tools.get(toolCallId);
      if (!pending) {
        throw new SessionTranscriptError(
          `Pi tool result entry ${entry.id} references missing tool call ${toolCallId}`
        );
      }
      pending.status = message.isError === true ? "error" : "done";
      Object.assign(pending, toolMedia(message, message.durationMs));
      const stat = diffStatFromResult(message);
      if (stat) {
        // Restored rows are already settled; zero prevents replaying the arrival animation.
        pending.diffStat = { ...stat, at: 0 };
      }
      continue;
    }

    throw new SessionTranscriptError(`Pi message entry ${entry.id} has unsupported role ${String(role)}`);
  }

  const last = messages.at(-1);
  if (lastLimit && last?.role === "assistant" && !last.isError) {
    last.truncated = lastLimit;
    last.isError = true;
  }
  return messages;
}

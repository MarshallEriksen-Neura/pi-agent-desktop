"use client";

/**
 * Agent bridge — turns the real pi event stream into UI motion:
 *
 *  - agent_start/agent_settled        → agentRunning (composer busy state)
 *  - agent_start                      → opens the turn window "本轮改动" reads against
 *  - edit-ish tools on workspace files → reload from disk, open in the editor,
 *                                        streaming-diff highlight on changed lines
 *  - `todo` tool calls                → the folded plan (see plan.ts)
 *  - bash tool output                 → streamed into the terminal drawer
 *
 * The scripted showcase (`demo` / startDemo) stays untouched — this module is
 * the real counterpart driving the same surfaces.
 */

import { getPiClient, onAnyTaskEvent } from "./client";
import { getPiStore } from "./store";
import { useSessions } from "./sessions";
import { getActiveTaskId, useTaskContext } from "./task-context";
import { useUI } from "@/lib/store";
import { useWorkspace, workspaceReadGuard } from "@/lib/workspace";
import { workspaceTargetIdFor } from "@/lib/workspace-target";
import { termBus, ansi } from "@/lib/terminal-bus";
import { editorBus } from "@/lib/editor-bus";
import { destroyPetBridge, initPetBridge } from "@/lib/pet/bridge";
import { useTerminalBlocks } from "@/lib/terminal-blocks";
import { diffStatFromArgs, diffStatFromResult, useDiffStats } from "./diff-stat";
import { buildDiff, diffBodyFromResult, filePathFromResult, useFileDiffs } from "./file-diffs";
import { isPlanTool, usePlan } from "./plan";
import { useTurn } from "./turn";
import { initialInspectorState, isFollowingAgent, useFileInspector } from "@/lib/file-inspector";
import { useSubagents } from "./subagents";
import {
  BASH_TOOL,
  EDIT_TOOL,
  argCommand,
  argPath,
  normPath,
  shellPrompt,
} from "./tool-label";

interface ToolRec {
  kind: "edit" | "bash" | "other";
  path?: string;
  isCurrent?: () => boolean;
  cwd?: string | null;
  /** file content before the edit (undefined if it wasn't loaded in time) */
  oldText?: string;
  /**
   * Resolves once the pre-edit snapshot attempt has settled. `tool_execution_end`
   * awaits it rather than racing it — losing that race used to mean no `oldText`
   * and therefore no diff at all, and the file has been overwritten by then, so
   * there is no second chance to read the old content.
   */
  snapshot?: Promise<void>;
  /**
   * Whether the file was readable before the edit. `false` means pi created it,
   * which is a real diff against empty (all additions) rather than unknown.
   */
  existedBefore?: boolean;
  /**
   * The edit tool's own arguments, kept for the +/- count. They describe the
   * change directly, which is what makes the badge survive a disk read-back that
   * never lands — the layout without an editor, a mocked backend, a path the
   * workspace store resolved differently than the agent did.
   */
  args?: Record<string, unknown>;
  /**
   * A `todo` call's arguments, carried from start to end.
   *
   * The plan folds at `tool_execution_end` so a failed call cannot advance a
   * step, but on that event both `toolName` and `args` are optional in the
   * protocol — the start event is the only place either is guaranteed.
   */
  planArgs?: Record<string, unknown>;
  /** chars of the bash partialResult already streamed to the terminal */
  streamed: number;
  /** block ID if in block mode */
  blockId?: string;
}

/* ── helpers ── */

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

/** tool result / partialResult → plain text (handles content-block shapes) */
function toText(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  const o = asRecord(v);
  if (typeof o.output === "string") return o.output;
  if (typeof o.text === "string") return o.text;
  if (Array.isArray(o.content)) {
    return o.content
      .map((c) => {
        const b = asRecord(c);
        return typeof b.text === "string" ? b.text : "";
      })
      .join("");
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function parentDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i > 0 ? p.slice(0, i) : p;
}

/** The execution binding in force for one task. */
function taskBinding(taskId: string) {
  const state = useSessions.getState();
  const session = state.sessions.find((item) => item.id === taskId);
  return session?.executionBinding ?? state.executionBinding;
}

/** Whether this task is bound to a remote execution target. */
function remoteTask(taskId: string): boolean {
  return taskBinding(taskId).kind === "ssh";
}

/**
 * Whether the workspace store is currently pointed at the host this task runs
 * on — the precondition for snapshotting and diffing its edits.
 *
 * The store holds one target at a time and the check has to happen per call, not
 * once at bind time: switching the execution target retargets the store
 * asynchronously, and reading the *local* file at a remote path (or the other way
 * round) would publish a diff for a file the agent never touched.
 */
function workspaceMatchesTask(taskId: string): boolean {
  return (
    useWorkspace.getState().targetId === workspaceTargetIdFor(taskBinding(taskId))
  );
}

const HIGHLIGHT_CAP = 400;

/** 1-based changed line numbers in `next` (common prefix/suffix trimmed) */
function changedLines(prev: string, next: string): number[] {
  const a = prev.split("\n");
  const b = next.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const lines: number[] = [];
  for (let i = start; i <= endB && lines.length < HIGHLIGHT_CAP; i++) lines.push(i + 1);
  return lines;
}

/* ── the bridge ── */

let bridged = false;
let bridgeUnlisteners: Array<() => void> = [];
let recs = new Map<string, ToolRec>();
let taskSwitchUnlisten: (() => void) | null = null;
let workspaceUnlisten: (() => void) | null = null;
let allTaskEditUnlisten: (() => void) | null = null;

/** Subscribe the agent surfaces to a specific task's pi event stream. */
function bindAgentBridge(taskId: string) {
  while (bridgeUnlisteners.length > 0) bridgeUnlisteners.pop()?.();
  recs = new Map<string, ToolRec>();

  const client = getPiClient(taskId);
  const remote = remoteTask(taskId);
  // The previous task may still be running. Its settle event no longer reaches
  // this bridge, and an already running task won't emit another start on focus.
  useUI.setState({ agentRunning: getPiStore(taskId).getState().status === "running" });

  bridgeUnlisteners.push(
    client.on("agent_start", () => {
      useUI.getState().beginAgentRun();
      // A new turn retires the previous window. Doing it here rather than on
      // agent_end is what lets the changes stay reviewable after the turn ends.
      useTurn.getState().begin(taskId);
    }),
  );
  const settle = () => useUI.getState().endAgentRun();
  bridgeUnlisteners.push(client.on("agent_settled", settle));

  bridgeUnlisteners.push(client.on("tool_execution_start", (e) => {
    if (e.type !== "tool_execution_start") return;
    const args = asRecord(e.args);
    const ui = useUI.getState();

    // pi can start tools before/without agent_start (e.g. sub-turns)
    if (!ui.agentRunning) ui.beginAgentRun();
    // …and for the same reason the turn window can still be missing here. Open
    // it rather than let the turn's edits fall outside every window.
    if (useTurn.getState().starts[taskId] === undefined) {
      useTurn.getState().begin(taskId);
    }

    const rec: ToolRec = { kind: "other", streamed: 0 };

    // Captured for remote tasks too: the plan is pi's own bookkeeping, not
    // workspace state, so it needs no filesystem on this side to be readable.
    if (isPlanTool(e.toolName)) rec.planArgs = args;

    /* Remote command output stays out of the local terminal drawer: it belongs to
       the remote Pi transcript, and a local drawer rendering it would be lying
       about which machine ran it.

       File edits used to be excluded on the same line, and are not any more. The
       workspace store is target-aware (`fs()` in workspace.ts resolves a port per
       targetId), so a remote edit snapshots and diffs through exactly the same
       path as a local one — which is what makes the changes roll-up work over
       SSH. It costs two extra SSH round trips per edit; that is latency, not
       correctness. The guard that remains is that the store is pointed at this
       task's host (see workspaceMatchesTask). */
    if (BASH_TOOL.test(e.toolName) && remote) {
      recs.set(e.toolCallId, rec);
      return;
    }

    if (EDIT_TOOL.test(e.toolName)) {
      if (!workspaceMatchesTask(taskId)) {
        recs.set(e.toolCallId, rec);
        return;
      }
      // Anchor-based editors resolve the file internally, so `insert` and
      // `replace` may have no path until their result patch arrives. Classify
      // them as edits now so end-event metrics and patches are not discarded.
      rec.kind = "edit";
      rec.args = args;
      const binding = taskBinding(taskId);
      rec.cwd = binding.kind === "ssh" ? binding.remoteCwd : useWorkspace.getState().root;
      const sameWorkspace = workspaceReadGuard();
      rec.isCurrent = () => sameWorkspace() && getActiveTaskId() === taskId && workspaceMatchesTask(taskId);
      const raw = argPath(args);
      if (raw) {
        rec.path = normPath(raw, rec.cwd);
        const path = rec.path;
        const ws = useWorkspace.getState();
        const cached = ws.docs[path];
        // Snapshot the pre-edit content, which both the changed-line highlight
        // and the +/- badge diff against. Whether the editor also *jumps* to the
        // file is a separate question: it should while the user is watching work
        // happen, and must not once they have pinned a file open themselves.
        rec.snapshot = (async () => {
          try {
            if (cached !== undefined) {
              rec.oldText = cached;
              rec.existedBefore = true;
            }
            if (isFollowingAgent()) await ws.openFile(path);
            else await ws.ensureDoc(path);
            if (!rec.isCurrent?.()) return;
            rec.oldText ??= useWorkspace.getState().docs[path];
            // the read leaves docs untouched when it fails, which is exactly
            // how a file pi is about to create reads here
            rec.existedBefore ??= rec.oldText !== undefined;
          } catch {
            // Never reject: tool_execution_end awaits this, and a rejection there
            // would discard the badge and the highlight with nothing to show for it.
            // `existedBefore` stays unset on purpose — an unexpected failure is not
            // evidence the file was absent, and guessing would invent removals.
          }
        })();
      }
    } else if (BASH_TOOL.test(e.toolName)) {
      rec.kind = "bash";
      const cmd = argCommand(args);

      const blocksStore = useTerminalBlocks.getState();
      if (blocksStore.viewMode === "blocks") {
        // blocks mode: create a command block for this agent bash
        rec.blockId = blocksStore.addBlock({
          source: "agent",
          command: cmd ?? e.toolName,
          output: "",
          status: "running",
          startedAt: Date.now(),
          toolCallId: e.toolCallId,
        });
      } else {
        // classic mode: write to xterm
        termBus.writeln(
          ansi.dim(`${shellPrompt(e.toolName)} `) + ansi.bold(cmd ?? e.toolName)
        );
      }
    }

    recs.set(e.toolCallId, rec);
  }));

  bridgeUnlisteners.push(client.on("tool_execution_update", (e) => {
    if (e.type !== "tool_execution_update") return;
    const rec = recs.get(e.toolCallId);
    if (!rec || rec.kind !== "bash") return;

    const text = toText(e.partialResult);
    if (text.length <= rec.streamed) return;

    const delta = text.slice(rec.streamed);
    rec.streamed = text.length;

    const blocksStore = useTerminalBlocks.getState();
    if (rec.blockId && blocksStore.viewMode === "blocks") {
      // blocks mode: append to the block
      blocksStore.appendOutput(rec.blockId, delta);
    } else {
      // classic mode: write to xterm
      termBus.write(delta.replace(/\r?\n/g, "\r\n"));
    }
  }));

  bridgeUnlisteners.push(client.on("tool_execution_end", (e) => {
    if (e.type !== "tool_execution_end") return;
    const rec = recs.get(e.toolCallId);
    recs.delete(e.toolCallId);

    /* Fold the plan ahead of the `rec` guard: it is pi's own bookkeeping, not
       workspace state, so it does not depend on the snapshot record surviving.
       Skipped when the call failed — an errored `todo` did not move the step. */
    const planArgs =
      rec?.planArgs ??
      (e.toolName !== undefined && isPlanTool(e.toolName) ? asRecord(e.args) : undefined);
    if (planArgs && !e.isError) {
      usePlan.getState().apply(taskId, {
        id: e.toolCallId,
        name: e.toolName ?? "todo",
        args: planArgs,
        status: "done",
      });
    }

    if (!rec) return;

    if (rec.kind === "bash") {
      const text = toText(e.result);
      const delta = text.slice(rec.streamed);

      const blocksStore = useTerminalBlocks.getState();
      if (rec.blockId && blocksStore.viewMode === "blocks") {
        // blocks mode: finalize the block
        if (delta) blocksStore.appendOutput(rec.blockId, delta);
        blocksStore.updateBlock(rec.blockId, {
          status: e.isError ? "error" : "success",
          endedAt: Date.now(),
        });
      } else {
        // classic mode: write remaining output to xterm
        if (delta.length > 0) {
          termBus.write(delta.replace(/\r?\n/g, "\r\n"));
        }
        if (!text.endsWith("\n")) termBus.writeln();
      }
      return;
    }

    if (rec.kind === "edit" && !e.isError) {
      const current = rec.isCurrent;
      if (!current?.()) return;
      const toolCallId = e.toolCallId;
      // Extension editors such as pi-hashline-edit-pro already return both their
      // operation metrics and a standard patch. Publish both before any workspace
      // IPC: the badge uses the editor's accounting, while the file/turn surfaces
      // use the patch's actual text delta if the pre-edit disk snapshot loses its
      // race with a fast tool.
      const reportedStat = diffStatFromResult(e.result);
      if (reportedStat && (reportedStat.added > 0 || reportedStat.removed > 0)) {
        useDiffStats.getState().record(toolCallId, reportedStat);
      }
      const reportedBody = diffBodyFromResult(e.result);
      const reportedPath = filePathFromResult(e.result);
      const path = rec.path ?? (reportedPath ? normPath(reportedPath, rec.cwd) : undefined);
      if (reportedBody && path) {
        useFileDiffs.getState().record(toolCallId, path, reportedBody, taskId);
        useFileInspector.getState().noteAgentEdit(path, toolCallId);
      }
      // Metrics do not need a file path, so the transcript badge can still be
      // truthful for an editor whose result omits one. Disk refresh, inspector
      // navigation, and recent changes do require an identified file.
      if (!path) return;
      void (async () => {
        await rec.snapshot; // only disk fallback/highlighting waits for the pre-edit read
        if (!current()) return;
        // a file pi created has no previous content, which is a diff against
        // empty — not an unknown one
        const oldText = rec.existedBefore === false ? "" : rec.oldText;
        const ws = useWorkspace.getState();
        await ws.reloadFile(path); // pull pi's write from disk
        if (!current()) return;
        // Re-focus only while the surface is still chasing the agent. Pinned, the
        // user keeps the file they were reading.
        if (isFollowingAgent()) await ws.openFile(path);
        if (!current()) return;
        void ws.refreshDir(parentDir(path)); // new files show up in the tree
        const newText = useWorkspace.getState().docs[path];

        /* Prefer the disk pair when the pre-edit snapshot won its race. Otherwise
           keep the result patch already published above; it carries the same real
           file delta without depending on workspace timing. */
        const diskBody =
          oldText !== undefined && newText !== undefined && newText !== oldText
            ? buildDiff(oldText, newText)
            : undefined;
        if (diskBody) {
          useFileDiffs.getState().record(toolCallId, path, diskBody, taskId);
          if (!reportedBody) {
            useFileInspector.getState().noteAgentEdit(path, toolCallId);
          }
        }
        const body = diskBody ?? reportedBody;

        /* Badge source priority: tool-reported metrics are authoritative and
           already published above. Without them, the disk diff observes what
           landed; tool arguments are the final fallback for native edit/write. */
        const stat =
          reportedStat ??
          (body
            ? { added: body.added, removed: body.removed, approx: body.approx }
            : diffStatFromArgs(rec.args ?? {}, oldText));
        if (
          !reportedStat &&
          stat &&
          (stat.added > 0 || stat.removed > 0)
        ) {
          useDiffStats.getState().record(toolCallId, stat);
        }

        // the highlight needs both real texts — it decorates actual line numbers
        if (oldText === undefined || newText === undefined) return;
        if (oldText === newText) return;
        const lines = changedLines(oldText, newText);
        if (lines.length === 0) return;
        // let the editor swap to the fresh doc before decorating it
        setTimeout(() => {
          if (current()) editorBus.highlight({ path, lines });
        }, 90);
      })();
    }
  }));
}

export function initAgentBridge() {
  if (bridged) return;
  bridged = true;

  // Exact editor metrics are task-independent transcript data. Keep this listener
  // across focus changes so an edit that finishes in a background conversation —
  // or after its foreground snapshot record was cleared — does not lose its badge.
  allTaskEditUnlisten = onAnyTaskEvent("tool_execution_end", (_taskId, e) => {
    if (
      e.type !== "tool_execution_end" ||
      e.isError ||
      !e.toolName ||
      !EDIT_TOOL.test(e.toolName) ||
      useDiffStats.getState().stats[e.toolCallId]
    ) {
      return;
    }
    const stat = diffStatFromResult(e.result);
    if (stat && (stat.added > 0 || stat.removed > 0)) {
      useDiffStats.getState().record(e.toolCallId, stat);
    }
  });
  // Initialize pet bridge alongside agent bridge
  initPetBridge(getActiveTaskId());

  bindAgentBridge(getActiveTaskId());

  // Inspector tabs and artifact paths belong to the workspace that opened them.
  workspaceUnlisten = useWorkspace.subscribe((state, previous) => {
    if (state.targetId === previous.targetId && state.root === previous.root) return;
    useFileInspector.setState(initialInspectorState);
    useSubagents.getState().focus(null);
  });

  // Rebind whenever the focused conversation switches so the task strip and
  // terminal reflect the active task's tool events.
  taskSwitchUnlisten = useTaskContext.subscribe((s, prev) => {
    if (s.activeTaskId === prev.activeTaskId) return;
    useSubagents.getState().focus(null);
    initPetBridge(s.activeTaskId);
    bindAgentBridge(s.activeTaskId);
  });
}

export function destroyAgentBridge() {
  if (!bridged) return;
  allTaskEditUnlisten?.();
  allTaskEditUnlisten = null;
  taskSwitchUnlisten?.();
  taskSwitchUnlisten = null;
  workspaceUnlisten?.();
  workspaceUnlisten = null;
  while (bridgeUnlisteners.length > 0) bridgeUnlisteners.pop()?.();
  destroyPetBridge();
  bridged = false;
}

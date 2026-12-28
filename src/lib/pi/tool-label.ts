"use client";

/**
 * Tool-label formatting — the single source of truth for how one pi tool call
 * reads in the UI. Both the live task strip (via agent-bridge) and the inline
 * activity lines inside a message render from these, so a `Read` looks the same
 * wherever it shows up.
 */

import { useWorkspace } from "@/lib/workspace";

/**
 * File-editing tools.
 *
 * pi's line-hash editor is named plain `replace` — `str_replace` is a different
 * vendor's spelling, and matching only the latter left `replace` rows classified
 * as generic: no write icon, no pre-edit snapshot, no changed-line highlight, no
 * +/- count. `insert` and `undo_last_change` are that editor's other two mutating
 * tools and cost the same when missing; `undo_last_change` costs more, because a
 * call that never reaches the edit branch never reloads the file either, leaving
 * the editor showing text that is no longer on disk.
 *
 * All three are registered by the `pi-hashline-edit-pro` extension rather than by
 * pi core, so `defaultTools` never lists them — which is how two of the three were
 * missed while `replace` got in, and how `undo_last_replace`, a name no tool has
 * ever had, was guessed into this list. The authoritative names are that
 * extension's `registerTool` calls (`src/{replace,insert,replace-undo}.ts`),
 * cross-checked against the `toolName` values in `~/.pi/agent/sessions/*.jsonl`.
 * Re-read both when upgrading pi *or its extensions*: like BASH_TOOL, a name
 * missing here fails silently rather than loudly.
 *
 * Breadth is kept to known editor names. Some hash-line calls do not carry a
 * path at start; agent-bridge records their result metrics immediately and uses
 * the standard result-patch headers to recover the file for diff attribution.
 */
export const EDIT_TOOL =
  /^(edit|write|multi[_-]?edit|replace|insert|undo[_-]?last[_-]?(?:change|replace|edit)|str[_-]?replace(?:[_-]?editor)?|create[_-]?file|apply[_-]?patch)$/i;
/**
 * Shell-family tools. pi's `powershell` tool (opt-in on Windows via
 * `defaultTools`) is built from the same definition as `bash` and takes the same
 * `command` argument, so it belongs in this bucket — and must be: agent-bridge
 * only streams tool output to the terminal for `kind === "bash"`.
 */
export const BASH_TOOL = /^(bash|shell|power[_-]?shell|pwsh|run[_-]?command|exec)$/i;
const READ_TOOL = /^(read|view|cat|open[_-]?file|read[_-]?file)$/i;
const SEARCH_TOOL = /^(grep|search|glob|find|rg|ls|list[_-]?(dir|files)?)$/i;
const WEB_TOOL = /^(web[_-]?(search|fetch)|fetch|http|browse|curl)$/i;
/**
 * Planning tools. pi's live todo list is plain `todo`; `plan_mode_question` and
 * `plan_mode_complete` are what plan mode calls instead, and used to fall through
 * to the generic wrench. Like BASH_TOOL and EDIT_TOOL this mirrors pi's tool
 * surface by hand, so re-check it against `defaultTools` when upgrading pi.
 *
 * Only for picking a row icon. The fold that builds the actual plan matches `todo`
 * and nothing else — see `isPlanTool` in plan.ts.
 */
const TASK_TOOL =
  /^(todo(?:[_-]?write)?|task|plan(?:[_-]mode[_-](?:question|complete))?)$/i;
const AGENT_TOOL = /^((sub)?agent|dispatch[_-]?agent|task[_-]?agent)$/i;
const MCP_TOOL = /^mcp(?:$|(?:__|:|\/))/i;

/** Semantic bucket a tool falls into — drives which icon the row shows. */
export type ToolKind =
  | "read"
  | "write"
  | "bash"
  | "search"
  | "web"
  | "task"
  | "agent"
  | "mcp"
  | "other";

export function toolKind(toolName: string): ToolKind {
  if (BASH_TOOL.test(toolName)) return "bash";
  if (EDIT_TOOL.test(toolName)) return "write";
  if (READ_TOOL.test(toolName)) return "read";
  if (SEARCH_TOOL.test(toolName)) return "search";
  if (WEB_TOOL.test(toolName)) return "web";
  if (TASK_TOOL.test(toolName)) return "task";
  if (AGENT_TOOL.test(toolName)) return "agent";
  if (MCP_TOOL.test(toolName)) return "mcp";
  return "other";
}

export function isMcpTool(toolName: string): boolean {
  return MCP_TOOL.test(toolName);
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

export function argPath(args: Record<string, unknown>): string | undefined {
  const p = args.path ?? args.file_path ?? args.filePath ?? args.file;
  return typeof p === "string" && p.length > 0 ? p : undefined;
}

export function argCommand(rawArgs: unknown): string | undefined {
  const args = asRecord(rawArgs);
  const c = args.command ?? args.cmd ?? args.script;
  return typeof c === "string" && c.length > 0 ? c : undefined;
}

/** normalize to the workspace key style (forward slashes, absolute in Tauri) */
export function normPath(raw: string, cwd = useWorkspace.getState().root): string {
  const root = (cwd ?? "").replace(/\\/g, "/");
  let p = raw.replace(/\\/g, "/");
  const absolute = /^[a-zA-Z]:\//.test(p) || p.startsWith("/");
  if (!absolute && root) p = root.replace(/\/+$/, "") + "/" + p.replace(/^\.\//, "");
  return p;
}

/** short display path relative to the project root */
export function relPath(p: string): string {
  const root = (useWorkspace.getState().root ?? "").replace(/\\/g, "/");
  const n = p.replace(/\\/g, "/");
  if (root && n.toLowerCase().startsWith(root.toLowerCase())) {
    return n.slice(root.length).replace(/^\/+/, "") || n;
  }
  return n;
}

const POWERSHELL_TOOL = /^(power[_-]?shell|pwsh)$/i;

/**
 * Prompt shown before a shell command — matches the prompt pi's own TUI renders
 * for that tool, so a PowerShell call doesn't read as a POSIX one on Windows.
 */
export function shellPrompt(toolName: string): string {
  return POWERSHELL_TOOL.test(toolName) ? "PS>" : "$";
}

/** headline for a tool call: `$ pnpm build`, `Read src/lib/pi/chat.ts`, `Grep` */
export function toolTitle(toolName: string, rawArgs: unknown, fallbackPath?: string): string {
  const args = asRecord(rawArgs);
  if (isMcpTool(toolName)) {
    const parts = toolName.split(/__|:|\//).filter(Boolean);
    return ["MCP", parts.slice(1).join("/") || parts[0]].filter(Boolean).join(" · ");
  }
  if (BASH_TOOL.test(toolName)) {
    const cmd = argCommand(args) ?? "";
    return `${shellPrompt(toolName)} ${cmd}`.trim();
  }
  const p = argPath(args) ?? fallbackPath;
  const name = toolName.charAt(0).toUpperCase() + toolName.slice(1);
  return p ? `${name} ${relPath(normPath(p))}` : name;
}

/** the dimmed trailing half of a row: the args that the title didn't cover */
export function toolDetail(rawArgs: unknown): string {
  const args = asRecord(rawArgs);
  const keys = Object.keys(args);
  if (keys.length === 0) return "";
  const skip = new Set([
    "path",
    "file_path",
    "filePath",
    "file",
    "command",
    "cmd",
    "script",
    "content",
    "oldText",
    "newText",
    "old_str",
    "new_str",
    // `replace` carries its whole patch here — line arrays and content hashes.
    // Dumped raw it fills the row with unreadable JSON; the +/- badge is the
    // legible version of the same fact. `lines` is `insert`'s equivalent.
    "changes",
    "lines",
    // pi passes a timeout on every shell call, so surfacing it just hangs
    // `timeout: 120000` off the end of every command row and says nothing
    "timeout",
    "timeoutMs",
    "timeout_ms",
  ]);
  const rest = keys.filter((k) => !skip.has(k));
  return rest
    .slice(0, 3)
    .map((k) => `${k}: ${argPreview(args[k]).slice(0, 40)}`)
    .join(" · ");
}

/**
 * One argument value as a short string. `String()` alone turns any object or
 * array into `[object Object]`, which is what a structured-argument tool used to
 * render as — `plan_mode_question` showed `questions: [object Object]` instead of
 * anything about the questions. Objects go through JSON so the preview carries
 * real content; primitives keep their plain form (no quotes around strings).
 */
function argPreview(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return "…"; // circular or otherwise unserializable
    }
  }
  return String(value);
}

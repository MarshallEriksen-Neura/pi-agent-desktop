"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@appica/ui-react/collapsible";
import { Spinner } from "@appica/ui-react/spinner";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Maximize2,
  MoreVertical,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useT } from "@/lib/i18n";
import { isLongText, longTextPreview, longTextStats } from "@/lib/long-text";
import { useMessageActions } from "@/lib/pi/message-actions";
import { useSessions } from "@/lib/pi/sessions";
import { useWorkspace } from "@/lib/workspace";
import { workspaceTargetIdFor } from "@/lib/workspace-target";
import {
  argCommand,
  argPath,
  normPath,
  relPath,
  shellPrompt,
  toolDetail,
  toolKind,
  toolTitle,
  EDIT_TOOL,
} from "@/lib/pi/tool-label";
import { htmlEditTarget } from "@/lib/pi/html-preview";
import { isSubagentTool, useSubagents } from "@/lib/pi/subagents";
import { useToolDiffStat } from "@/lib/pi/diff-stat";
import { useFileDiff } from "@/lib/pi/file-diffs";
import { isPlanTool, summarizePlanCall, type PlanCallSummary } from "@/lib/pi/plan";
import { useFileInspector } from "@/lib/file-inspector";
import { useSubagentRow } from "./Subagents";
import type { ChatToolCall } from "@/lib/pi/chat";
import { openHtmlFile } from "@/lib/open-external";
import { ActivityLine } from "./ActivityLine";
import { DiffStatBadge } from "./DiffStatBadge";
import { ImageLightbox } from "./ImageLightbox";
import { ToolOutput } from "./ToolOutput";
import { LongTextModal } from "./LongTextModal";
import { useChat, type ChatMessage } from "@/lib/pi/chat";
import type { ChatDisclosure } from "@/lib/pi/chat-disclosure";
import { transcriptRowKey } from "@/lib/pi/session-transcript";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "./ai-elements/Reasoning";
import { Tool as ElementsTool } from "./ai-elements/Tool";

// Temporary visual trial switch. Set false to restore the original Pi rows.
const USE_AI_ELEMENTS_CHAT_PARTS = true;

// Lazy: keeps streamdown + shiki out of the route's First Load JS.
const StreamdownRenderer = dynamic(
  () => import("./StreamdownRenderer").then((m) => m.StreamdownRenderer),
  { ssr: false },
);

interface MessageBubbleProps {
  m: ChatMessage;
  disclosureState?: ChatDisclosure;
  /** Play the entrance animation. Set false for historical messages so
   *  virtualized re-mounts don't replay the entrance on scroll. */
  animateIn?: boolean;
  /**
   * This message continues the previous one's turn (the message before it is
   * also from the assistant), so it drops its leading margin and the two read
   * as one list instead of two blocks.
   */
  tight?: boolean;
}

/**
 * Does this message carry text that markdown will actually put on screen?
 *
 * pi routinely closes a thinking-only message with a bare `"\n\n"` text block,
 * so `m.text` is truthy while Streamdown renders an empty container from it. The
 * text row is not free: it also holds the `⋮` menu, a 24px button parked at
 * opacity 0 until hover, which sets the row's height. A truthy-only check
 * therefore buys ~24px of blank space under every "已思考" line. Every gate on
 * "does this message have text" goes through here.
 *
 * Only the gates use the trimmed value — the raw text is what gets rendered and
 * copied, because trimming it would turn a leading four-space indent (an
 * indented code block) into a paragraph.
 */
function hasText(m: ChatMessage): boolean {
  return (m.text ?? "").trim().length > 0;
}

/**
 * Does this message put anything on screen?
 *
 * pi opens a new assistant message on every `message_start`, and some of those
 * carry nothing we render — a turn's tool results are fed back as their own
 * message, and providers may bracket a no-op with start/end. Those arrive with
 * empty text, empty thinking and no tool calls. Rendering one still costs its
 * vertical margin, so a few in a row show up as unexplained dead space between
 * two groups of tool rows. Callers filter with this instead, which also keeps
 * Virtuoso from reserving a row per invisible message.
 *
 * `streaming` is deliberately not a reason to render. An empty streaming message
 * is precisely the state AgentPanel's footer loader covers, so counting it here
 * would stack an empty message's margin on top of that loader; it becomes
 * renderable the moment its first token, tool call or error lands.
 */
export function hasRenderableContent(m: ChatMessage): boolean {
  // Written to tolerate a partial message even though the type says otherwise:
  // `load()` restores persisted transcripts and only normalizes `tools`, and
  // remote rows are mapped from a gateway payload. The render paths below use
  // truthy checks for the same reason, so a field this predicate would trip on
  // is a field they would have simply skipped.
  return Boolean(
    hasText(m) ||
      m.thinking ||
      // Not `tools.length`: a message whose only calls are pi's `list`/`get` plan
      // reads draws no rows, and counting it here is how an invisible message ends
      // up holding a Virtuoso row and its margin.
      (m.tools?.length ? toolRows(m.tools).length > 0 : false) ||
      m.isError ||
      m.images?.length ||
      m.delivery
  );
}

// Streaming updates replace the active message only. Leave the other measured
// bubbles alone, including their Markdown trees and open tool cards.
export const MessageBubble = memo(function MessageBubble({
  m, animateIn = true, tight = false, disclosureState,
}: MessageBubbleProps) {
  const t = useT();
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [longTextOpen, setLongTextOpen] = useState(false);
  const userLongText = m.role === "user" && hasText(m) && isLongText(m.text);
  const userLongTextStats = userLongText ? longTextStats(m.text) : null;
  const [showCopy, showCopyOn, hideCopySoon, keepCopy] = useHoverReveal();

  if (m.role === "user") {
    return (
      <>
        <motion.div
          initial={animateIn ? { opacity: 0, y: 8 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: "spring", stiffness: 400, damping: 28 }}
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 4,
            margin: "6px 0",
            position: "relative",
          }}
          onMouseEnter={showCopyOn}
          onMouseLeave={hideCopySoon}
        >
        {(m.images?.length ?? 0) > 0 && (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "flex-end",
              gap: 6,
              maxWidth: "85%",
            }}
          >
            {m.images!.map((src, i) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={i}
                src={src}
                alt=""
                title={t("agent.viewImage")}
                onClick={() => setPreviewSrc(src)}
                style={{
                  maxWidth: 140,
                  maxHeight: 140,
                  borderRadius: 12,
                  border: "1px solid var(--separator)",
                  display: "block",
                  cursor: "zoom-in",
                }}
              />
            ))}
          </div>
        )}
        {/* delivered mid-turn (steer/follow-up), or handed over and rejected */}
        {(m.delivery || m.deliveryStatus || m.isError) && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 5,
              fontSize: 10.5,
              color: m.isError ? "var(--danger)" : "var(--text-secondary)",
              fontFamily: "var(--font-mono)",
            }}
          >
            {m.delivery && (
              <span>
                {m.deliveryStatus || m.isError
                  ? t(m.delivery === "steer" ? "composer.deliverySteer" : "composer.deliveryQueue")
                  : t(m.delivery === "steer" ? "message.steered" : "message.queued")}
              </span>
            )}
            {m.isError ? (
              <span>{t("message.undelivered")}{m.errorText && ` · ${m.errorText}`}</span>
            ) : m.deliveryStatus && (
              <span>{t(`message.delivery.${m.deliveryStatus}`)}</span>
            )}
          </div>
        )}
        {hasText(m) && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4, width: "100%" }}>
            <BubbleCopyButton
              text={m.text}
              visible={showCopy}
              onEnter={keepCopy}
              onLeave={hideCopySoon}
            />
            {userLongText ? (
              <button
                type="button"
                onClick={() => setLongTextOpen(true)}
                aria-label={t("longText.openViewer")}
                title={t("longText.openViewer")}
                style={{
                  width: "min(92%, 520px)",
                  display: "grid",
                  gridTemplateColumns: "34px minmax(0, 1fr) 24px",
                  alignItems: "center",
                  gap: 10,
                  padding: "10px 11px",
                  border: "1px solid var(--separator)",
                  borderLeft: "3px solid var(--accent)",
                  borderRadius: 14,
                  borderBottomRightRadius: 5,
                  background: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  textAlign: "left",
                  cursor: "pointer",
                  boxShadow: "0 1px 3px rgba(0, 0, 0, 0.04)",
                }}
              >
                <span
                  aria-hidden
                  style={{
                    width: 34,
                    height: 34,
                    display: "grid",
                    placeItems: "center",
                    borderRadius: 9,
                    background: "var(--accent-muted)",
                    color: "var(--accent)",
                  }}
                >
                  <FileText size={16} />
                </span>
                <span style={{ minWidth: 0, display: "grid", gap: 3 }}>
                  <span
                    style={{
                      display: "flex",
                      alignItems: "baseline",
                      gap: 8,
                      minWidth: 0,
                    }}
                  >
                    <span style={{ fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap" }}>
                      {t("longText.viewTitle")}
                    </span>
                    <span
                      style={{
                        minWidth: 0,
                        overflow: "hidden",
                        color: "var(--text-tertiary)",
                        fontFamily: "var(--font-mono)",
                        fontSize: 10,
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {t("longText.stats", {
                        characters: String(userLongTextStats?.characters ?? 0),
                        lines: String(userLongTextStats?.lines ?? 0),
                      })}
                    </span>
                  </span>
                  <span
                    style={{
                      overflow: "hidden",
                      color: "var(--text-secondary)",
                      fontSize: 11.5,
                      lineHeight: 1.35,
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {longTextPreview(m.text)}
                  </span>
                </span>
                <Maximize2 size={14} style={{ color: "var(--text-tertiary)" }} />
              </button>
            ) : (
              <div
                style={{
                  maxWidth: "85%",
                  padding: "8px 13px",
                  borderRadius: 16,
                  borderBottomRightRadius: 5,
                  background: "var(--accent)",
                  color: "var(--text-on-accent)",
                  fontSize: 13,
                  lineHeight: 1.5,
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                }}
              >
                {m.text}
              </div>
            )}
          </div>
        )}
        </motion.div>
        <ImageLightbox src={previewSrc} onClose={() => setPreviewSrc(null)} />
        <LongTextModal
          open={longTextOpen}
          value={m.text}
          mode="view"
          onClose={() => setLongTextOpen(false)}
        />
      </>
    );
  }

  return (
    <AssistantMessage m={m} animateIn={animateIn} tight={tight} disclosureState={disclosureState} />
  );
});

/** Hover-reveal state with a grace window so the pointer can cross the small
 *  gap between the bubble and its floating copy button without it vanishing. */
function useHoverReveal(): [boolean, () => void, () => void, () => void] {
  const [visible, setVisible] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const show = () => {
    window.clearTimeout(timer.current);
    setVisible(true);
  };
  const scheduleHide = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setVisible(false), 150);
  };
  const keep = () => {
    window.clearTimeout(timer.current);
    setVisible(true);
  };

  return [visible, show, scheduleHide, keep];
}

/** Keep the hover action within the measured row. Even an opacity-zero
 * absolute button below the last message extends the browser's scrollHeight. */
function BubbleCopyButton({
  text,
  visible,
  onEnter,
  onLeave,
}: {
  text: string;
  visible: boolean;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const { copyMarkdown } = useMessageActions(text);

  const handleCopy = async () => {
    await copyMarkdown();
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <motion.button
      onClick={handleCopy}
      initial={false}
      animate={{ opacity: visible ? 1 : 0, y: visible ? 0 : -2 }}
      transition={{ duration: 0.12 }}
      aria-label={t("message.copy")}
      title={t(copied ? "message.copied" : "message.copy")}
      onMouseEnter={(e) => {
        onEnter();
        (e.currentTarget as HTMLButtonElement).style.background = "var(--bg-sunken)";
      }}
      onMouseLeave={(e) => {
        onLeave();
        (e.currentTarget as HTMLButtonElement).style.background = "var(--bg-base)";
      }}
      style={{
        flexShrink: 0,
        width: 24,
        height: 24,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 6,
        border: "1px solid var(--separator)",
        background: "var(--bg-base)",
        boxShadow: "var(--shadow-sm)",
        color: copied ? "var(--accent)" : "var(--text-tertiary)",
        fontSize: 11.5,
        cursor: "pointer",
        pointerEvents: visible ? "auto" : "none",
        transition: "background 0.15s ease, color 0.15s ease",
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </motion.button>
  );
}

function AssistantMessage({
  m,
  animateIn,
  tight,
  disclosureState,
}: {
  m: ChatMessage;
  animateIn: boolean;
  tight: boolean;
  disclosureState?: ChatDisclosure;
}) {
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [showCopy, showCopyOn, hideCopySoon, keepCopy] = useHoverReveal();
  const { copyMarkdown, fork } = useMessageActions(m.text, m.id);

  const handleCopy = async () => {
    await copyMarkdown();
    setMenuOpen(false);
  };

  const handleFork = () => {
    fork();
    setMenuOpen(false);
  };

  /* What the transcript shows for this message's tool calls. Plan calls do not map
     one-to-one onto rows: pi's `list`/`get` reads produce none at all, and a burst
     of `create`s collapses into a single "added N steps" line. Before this, a
     seven-step plan wrote seven identical rows saying `todo`. */
  const rows = useMemo(() => toolRows(m.tools), [m.tools]);

  return (
    <motion.div
      initial={animateIn ? { opacity: 0, y: 8 } : false}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: "spring", stiffness: 400, damping: 28 }}
      style={{
        /* One pi turn arrives as several assistant messages (text, then a batch
           of tool calls, then more text). Only the first pays the leading
           margin, so a run of tool rows keeps a single rhythm instead of
           gaining a 16px seam wherever pi happened to split the turn. */
        margin: tight ? "0 0 4px" : "6px 0 10px",
        position: "relative",
      }}
      onMouseEnter={() => {
        setMenuOpen(false);
        showCopyOn();
      }}
      onMouseLeave={hideCopySoon}
    >
      {m.thinking && <ThinkingBlock
        text={m.thinking}
        done={!m.streaming}
        rowKey={transcriptRowKey(m)}
        disclosureState={disclosureState}
      />}

      {m.isError && <ErrorNotice m={m} />}

      {rows.map((row, i) =>
        row.type === "plan" ? (
          <PlanToolRow
            key={row.id}
            summary={row.summary}
            count={row.count}
            animateIn={animateIn && i === rows.length - 1}
          />
        ) : (
          <div key={row.tool.id}>
            {!m.imageGeneration && (
              <ToolRow
                tool={row.tool}
                rowKey={transcriptRowKey(m)}
                disclosureState={disclosureState}
                // Only animate the freshly-started row, never a virtualized re-mount.
                animateIn={animateIn && i === rows.length - 1}
              />
            )}
            <ToolOutput tool={row.tool} generation={m.imageGeneration} />
          </div>
        ),
      )}

      {(hasText(m) || (m.streaming && !m.imageGeneration)) && (
        <div style={{ position: "relative", display: "flex", gap: 4, alignItems: "flex-start", minWidth: 0 }}>
          {/* minWidth:0 — a flex item defaults to min-width:auto, which refuses to
              shrink under its content's intrinsic width. Without it a long URL or
              code line sets the row's width and the reply runs past the panel
              edge instead of wrapping to it. */}
          <div className="sd-bridge" style={{ flex: 1, minWidth: 0, padding: "2px 2px 0" }}>
            <StreamdownRenderer text={m.text} animating={m.streaming} />
          </div>

          {/* Reserve the same action column while streaming so finishing the
              reply cannot rewrap all its paragraphs in a narrower column. */}
          {m.streaming ? (
            <div aria-hidden style={{ flex: "0 0 48px" }} />
          ) : (
            <div style={{ position: "sticky", top: 0, display: "flex", flex: "0 0 48px" }}>
              <BubbleCopyButton
                text={m.text}
                visible={showCopy}
                onEnter={keepCopy}
                onLeave={hideCopySoon}
              />
              <motion.button
                onClick={() => setMenuOpen(!menuOpen)}
                whileTap={{ scale: 0.88 }}
                aria-label="Message options"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  border: "none",
                  background: menuOpen ? "var(--bg-base)" : "transparent",
                  color: "var(--text-tertiary)",
                  cursor: "pointer",
                  opacity: menuOpen ? 1 : 0,
                  transition: "opacity 0.15s ease, background 0.15s ease",
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLButtonElement).style.opacity = "1";
                }}
                onMouseLeave={(e) => {
                  if (!menuOpen) {
                    (e.currentTarget as HTMLButtonElement).style.opacity = "0";
                  }
                }}
              >
                <MoreVertical size={14} />
              </motion.button>

              {menuOpen && (
                <motion.div
                  role="menu"
                  initial={{ opacity: 0, scale: 0.95, y: -4 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  transition={{ duration: 0.12 }}
                  style={{
                    position: "absolute",
                    top: "100%",
                    right: 0,
                    marginTop: 4,
                    minWidth: 120,
                    borderRadius: 8,
                    border: "1px solid var(--separator)",
                    background: "var(--bg-base)",
                    boxShadow: "var(--shadow-md)",
                    padding: "4px",
                    zIndex: 10,
                  }}
                  onMouseLeave={() => setMenuOpen(false)}
                >
                  <button
                    role="menuitem"
                    onClick={handleCopy}
                    style={{
                      display: "block",
                      width: "100%",
                      padding: "6px 10px",
                      fontSize: 12.5,
                      textAlign: "left",
                      border: "none",
                      borderRadius: 6,
                      background: "transparent",
                      color: "var(--text-primary)",
                      cursor: "pointer",
                      transition: "background 0.1s ease",
                    }}
                    onMouseEnter={(e) => {
                      (e.currentTarget as HTMLButtonElement).style.background = "var(--bg-sunken)";
                    }}
                    onMouseLeave={(e) => {
                      (e.currentTarget as HTMLButtonElement).style.background = "transparent";
                    }}
                  >
                    {t("message.copy")}
                  </button>
                  <button
                    role="menuitem"
                    onClick={handleFork}
                    style={{
                      display: "block",
                      width: "100%",
                      padding: "6px 10px",
                      fontSize: 12.5,
                      textAlign: "left",
                      border: "none",
                      borderRadius: 6,
                      background: "transparent",
                      color: "var(--text-primary)",
                      cursor: "pointer",
                      transition: "background 0.1s ease",
                    }}
                    onMouseEnter={(e) => {
                      (e.currentTarget as HTMLButtonElement).style.background = "var(--bg-sunken)";
                    }}
                    onMouseLeave={(e) => {
                      (e.currentTarget as HTMLButtonElement).style.background = "transparent";
                    }}
                  >
                    {t("message.fork")}
                  </button>
                </motion.div>
              )}
            </div>
          )}
        </div>
      )}
    </motion.div>
  );
}

/**
 * What the transcript shows for one message's tool calls.
 *
 * Not one row per call. pi's `todo` tool is chatty — a plan written in one go is a
 * run of `create`s, and it re-reads the list with `list`/`get` constantly — and
 * before this every one of those was its own row reading `todo`. Reads produce no
 * row and a run of creates collapses to one, so the plan takes the transcript the
 * one line it is worth.
 */
type ToolRowItem =
  | { type: "tool"; tool: ChatToolCall }
  | { type: "plan"; id: string; summary: PlanCallSummary; count: number };

function toolRows(tools: readonly ChatToolCall[]): ToolRowItem[] {
  const rows: ToolRowItem[] = [];
  for (const tool of tools) {
    if (!isPlanTool(tool.name)) {
      rows.push({ type: "tool", tool });
      continue;
    }
    const summary = summarizePlanCall(tool);
    // the model reading its own notes back is not an event
    if (!summary) continue;
    const last = rows[rows.length - 1];
    // Only `created` collapses. Starting and finishing steps are distinct events
    // and reading them as a chronology is the point.
    if (summary.kind === "created" && last?.type === "plan" && last.summary.kind === "created") {
      last.count += 1;
      continue;
    }
    rows.push({ type: "plan", id: tool.id, summary, count: 1 });
  }
  return rows;
}

/** The plan's one line in the transcript, and the way into the full checklist. */
function PlanToolRow({
  summary,
  count,
  animateIn,
}: {
  summary: PlanCallSummary;
  count: number;
  animateIn: boolean;
}) {
  const t = useT();
  const active = useFileInspector((s) => s.open && s.segment === "task");
  const label =
    summary.label ??
    (summary.step !== undefined ? t("plan.rowStep", { step: summary.step }) : undefined);

  let title: string;
  if (count > 1) title = t("plan.rowCreatedMany", { count });
  else if (summary.kind === "removed") title = t("plan.rowRemoved");
  else if (label === undefined) title = t("plan.rowChanged");
  else if (summary.kind === "created") title = t("plan.rowCreated", { label });
  else if (summary.kind === "started") title = t("plan.rowStarted", { label });
  else if (summary.kind === "completed") title = t("plan.rowCompleted", { label });
  else title = t("plan.rowChanged");

  return (
    <ActivityLine
      status="done"
      toolName="todo"
      title={title}
      animateIn={animateIn}
      onClick={() => useFileInspector.getState().openTask("plan")}
      active={active}
      ariaLabel={t("plan.open")}
      trailing={<ChevronRight size={12} />}
    />
  );
}

/**
 * One tool call in the transcript. Subagents get the interactive variant: their
 * call returns the moment the worker is forked, so this row — not the tool
 * result — is where the real work is followed and opened. Edits get a variant
 * that reports how many lines moved.
 *
 * Branching on the tool *name* rather than inside one component keeps the store
 * subscription off the ordinary rows, and the branch is stable for a given call.
 */
function LegacyToolRow({ tool, animateIn }: { tool: ChatToolCall; animateIn: boolean }) {
  if (isSubagentTool(tool.name)) {
    return <SubagentToolRow tool={tool} animateIn={animateIn} />;
  }
  if (EDIT_TOOL.test(tool.name)) {
    return <EditToolRow tool={tool} animateIn={animateIn} />;
  }
  if (toolKind(tool.name) === "read") {
    return <ReadToolRow tool={tool} animateIn={animateIn} />;
  }
  return (
    <ActivityLine
      status={tool.status}
      toolName={tool.name}
      title={toolTitle(tool.name, tool.args)}
      detail={toolDetail(tool.args)}
      animateIn={animateIn}
    />
  );
}

/**
 * AI Elements-style tool shell used for the trial. The existing specialized
 * rows remain inside the content area so file, diff, and subagent interactions
 * keep working and can be restored as the default without losing code.
 */
function ToolRow({ tool, animateIn, disclosureState, rowKey }: {
  tool: ChatToolCall; animateIn: boolean; disclosureState?: ChatDisclosure; rowKey: string;
}) {
  const t = useT();
  if (!USE_AI_ELEMENTS_CHAT_PARTS) {
    return <LegacyToolRow tool={tool} animateIn={animateIn} />;
  }
  const kind = toolKind(tool.name);
  const specialized = isSubagentTool(tool.name) || EDIT_TOOL.test(tool.name) || kind === "read";
  const command = kind === "bash" ? argCommand(tool.args) : undefined;
  const detail = specialized ? undefined : toolDetail(tool.args);
  const disclosureKey = JSON.stringify([rowKey, tool.id]);
  return (
    <ElementsTool
      tool={tool}
      defaultOpen={disclosureState?.tools.has(disclosureKey)}
      onOpenChange={(open) => {
        if (open) disclosureState?.tools.add(disclosureKey);
        else disclosureState?.tools.delete(disclosureKey);
      }}
      trailing={command && (
        <code className="ai-elements-command-preview">{shellPrompt(tool.name)} {command}</code>
      )}
    >
      {specialized ? (
        <LegacyToolRow tool={tool} animateIn={animateIn} />
      ) : (
        <div className="ai-elements-tool-detail">
          {command && <code className="ai-elements-command">{command}</code>}
          {detail || (!command && t("agent.noToolDetails"))}
        </div>
      )}
    </ElementsTool>
  );
}

/**
 * Inspector wiring shared by the file rows.
 *
 * Opening a file also drops the subagent inspector's focus: the two panels dock
 * in the same column, so the row clicked last is the one that gets it. Returns
 * nothing openable when neither the call nor its recorded result carries a
 * path — a dead control that looks live is worse than a plain row.
 */
function useFileRow(
  tool: ChatToolCall,
  kind: "read" | "edit",
  fallbackPath?: string,
) {
  const t = useT();
  const binding = useSessions((s) => s.executionBinding);
  const targetId = useWorkspace((s) => s.targetId);
  const root = useWorkspace((s) => s.root);
  const raw = argPath(
    typeof tool.args === "object" && tool.args !== null
      ? (tool.args as Record<string, unknown>)
      : {},
  ) ?? fallbackPath;
  const path = raw ? normPath(raw, binding.kind === "ssh" ? binding.remoteCwd : root) : undefined;

  const active = useFileInspector(
    (s) => s.open && path !== undefined && s.activePath === path,
  );

  if (!path || targetId !== workspaceTargetIdFor(binding)) return undefined;
  return {
    active,
    label: t("inspector.open", { file: relPath(path) }),
    open: () => {
      useSubagents.getState().focus(null);
      useFileInspector.getState().openTab({
        path,
        // an edit row points at its own diff; a read row only asks for the file
        toolCallId: kind === "edit" ? tool.id : undefined,
        kind,
        sinceAt: tool.at,
      });
    },
  };
}

/** A `Read` row — opens the file it read in the inspector. */
function ReadToolRow({
  tool,
  animateIn,
}: {
  tool: ChatToolCall;
  animateIn: boolean;
}) {
  const row = useFileRow(tool, "read");
  return (
    <ActivityLine
      status={tool.status}
      toolName={tool.name}
      title={toolTitle(tool.name, tool.args)}
      detail={toolDetail(tool.args)}
      animateIn={animateIn}
      onClick={row?.open}
      active={row?.active}
      ariaLabel={row?.label}
    />
  );
}

/**
 * An edit row, which grows a `+12 −3` badge the moment the write lands. The stat
 * arrives from the agent bridge (keyed by tool call). Restored Pi transcripts
 * carry the editor's persisted result metrics, so their rows keep the same badge
 * without pretending the edit just landed.
 * An edit that wrote an HTML page also grows an "open in browser" affordance:
 * the whole point of having the agent write a page is to look at it, and the
 * browser resolves the page's relative assets against the file itself.
 */
function EditToolRow({
  tool,
  animateIn,
}: {
  tool: ChatToolCall;
  animateIn: boolean;
}) {
  const t = useT();
  const remoteMode = useSessions((s) => s.executionBinding.kind === "ssh");
  const liveStat = useToolDiffStat(tool.id);
  const stat = liveStat ?? tool.diffStat;
  const recordedDiff = useFileDiff(tool.id);
  const row = useFileRow(tool, "edit", recordedDiff?.path);
  const changed = stat && (stat.added > 0 || stat.removed > 0);
  // the preview opens the file as it is on disk now, so it only shows once the
  // write has landed — not while the call is still running
  const target =
    !remoteMode && tool.status === "done" ? htmlEditTarget(tool.name, tool.args) : undefined;
  return (
    <ActivityLine
      status={tool.status}
      toolName={tool.name}
      title={toolTitle(tool.name, tool.args, recordedDiff?.path)}
      detail={toolDetail(tool.args)}
      animateIn={animateIn}
      onClick={row?.open}
      active={row?.active}
      ariaLabel={row?.label}
      trailing={
        <>
          {changed ? <DiffStatBadge stat={stat} /> : undefined}
          {target && (
            <button
              type="button"
              title={t("agent.previewInBrowser")}
              onClick={(e) => {
                // the row itself opens the inspector — this control is a
                // different destination, so it keeps the click
                e.stopPropagation();
                openHtmlFile(target);
              }}
              style={previewButtonStyle}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.color = "var(--accent)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.color = "var(--text-tertiary)";
              }}
            >
              {/* stroke matched to the row's appica tool icon (1.75, not lucide's 2) */}
              <ExternalLink size={11} strokeWidth={1.75} />
              {t("agent.previewInBrowser")}
            </button>
          )}
        </>
      }
    />
  );
}

const previewButtonStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 3,
  border: "none",
  background: "transparent",
  color: "var(--text-tertiary)",
  fontSize: 10.5,
  cursor: "pointer",
  padding: 0,
  transition: "color 0.15s ease",
};

function SubagentToolRow({ tool, animateIn }: { tool: ChatToolCall; animateIn: boolean }) {
  const title = toolTitle(tool.name, tool.args);
  const row = useSubagentRow(tool.id, title);

  // Nothing tracked for this call — a transcript restored from history has no
  // snapshot to open, so it stays a plain row rather than a dead control.
  if (!row) {
    return (
      <ActivityLine
        status={tool.status}
        toolName={tool.name}
        title={title}
        detail={toolDetail(tool.args)}
        animateIn={animateIn}
      />
    );
  }

  return (
    <ActivityLine
      status={tool.status}
      toolName={tool.name}
      title={title}
      // while it works, the row reports the worker's current tool instead of the
      // arguments it was launched with
      detail={row.detail ?? toolDetail(tool.args)}
      animateIn={animateIn}
      onClick={() => {
        // the docked column holds one inspector at a time; this row just claimed it
        useFileInspector.getState().close();
        row.open();
      }}
      active={row.active}
      trailing={row.trailing}
      ariaLabel={row.label}
    />
  );
}

/** Map a failure to an actionable hint. Ordered: an auth phrase wins over a
 *  bare status code, since 403 bodies often also mention quotas. */
function errorHintKey(text: string): string | null {
  if (/401|403|unauthorized|forbidden|permission|credential|api[ _-]?key|invalid[ _-]?token|only allows/i.test(text))
    return "agent.errorHintAuth";
  if (/429|rate[ _-]?limit|quota|too many requests|insufficient/i.test(text))
    return "agent.errorHintRate";
  if (/50\d|529|overloaded|internal server error|bad gateway|service unavailable/i.test(text))
    return "agent.errorHintServer";
  if (/econnrefused|enotfound|etimedout|econnreset|fetch failed|network|socket|proxy|certificate|timed? ?out/i.test(text))
    return "agent.errorHintNetwork";
  return null;
}

/**
 * In-transcript failure notice.
 *
 * Deliberately quiet: a hairline left rule and a faint tint rather than a
 * filled red card, so a failed turn reads as part of the conversation instead
 * of an alert box. The headline is the one-line summary; raw upstream text goes
 * in a monospace block — inline when it's short, collapsed when it isn't.
 */
function ErrorNotice({ m }: { m: ChatMessage }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const retryLast = useChat((s) => s.retryLast);
  const latest = useChat((s) => s.messages.at(-1)?.id === m.id);
  const streaming = useChat((s) => s.streaming);

  const summary = m.truncated
    ? t(m.truncated === "short" ? "agent.outputBudgetLow" : "agent.outputTruncated")
    : m.errorText ?? t("agent.taskFailed");
  const detail = (m.errorDetail ?? "").trim();
  const hintKey = errorHintKey(`${summary}\n${detail}`);
  // Short single-line detail is the most useful part of the notice — showing it
  // costs one line, so don't bury it behind a disclosure.
  const inlineDetail = detail.length > 0 && detail.length <= 220 && !detail.includes("\n");

  const { copyMarkdown } = useMessageActions(
    detail ? `${summary}\n\n${detail}` : summary,
    m.id
  );

  const handleCopy = async () => {
    await copyMarkdown();
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const detailStyle: React.CSSProperties = {
    fontFamily: "var(--font-mono)",
    fontSize: 11.5,
    lineHeight: 1.5,
    color: "var(--text-secondary)",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  };

  return (
    <div
      style={{
        margin: "6px 0",
        padding: "8px 11px",
        borderRadius: 8,
        borderLeft: "2px solid color-mix(in srgb, var(--danger) 70%, transparent)",
        background: "color-mix(in srgb, var(--danger) 7%, var(--bg-elevated))",
        fontSize: 12.5,
        lineHeight: 1.55,
        color: "var(--text-primary)",
      }}
    >
      <div style={{ display: "flex", gap: 7, alignItems: "flex-start" }}>
        <TriangleAlert
          size={13}
          style={{ color: "var(--danger)", flexShrink: 0, marginTop: 3 }}
        />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ overflowWrap: "anywhere" }}>{summary}</div>

          {inlineDetail && <div style={{ ...detailStyle, marginTop: 3 }}>{detail}</div>}

          {hintKey && (
            <div style={{ marginTop: 4, fontSize: 11.5, color: "var(--text-tertiary)" }}>
              {t(hintKey)}
            </div>
          )}

          {detail && !inlineDetail && (
            <Collapsible open={open} onOpenChange={setOpen} style={{ marginTop: 5 }}>
              <CollapsibleTrigger style={errorActionStyle}>
                {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                {t(open ? "agent.errorLess" : "agent.errorMore")}
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div
                  style={{
                    ...detailStyle,
                    marginTop: 5,
                    padding: "6px 8px",
                    borderRadius: 6,
                    background: "var(--bg-sunken)",
                    maxHeight: 220,
                    overflowY: "auto",
                  }}
                >
                  {detail}
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}

          <div style={{ display: "flex", gap: 4, marginTop: 6 }}>
            {!streaming && latest && m.truncated !== "short" && (
              <button onClick={() => void retryLast()} style={errorActionStyle}>
                <RotateCcw size={11} />
                {t("agent.errorRetry")}
              </button>
            )}
            <button onClick={handleCopy} style={errorActionStyle}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              {t(copied ? "agent.errorCopied" : "agent.errorCopy")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const errorActionStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  width: "auto",
  height: "auto",
  padding: "3px 7px",
  borderRadius: 6,
  border: "none",
  background: "transparent",
  color: "var(--text-secondary)",
  fontSize: 11.5,
  cursor: "pointer",
};

function LegacyThinkingBlock({ text, done }: { text: string; done: boolean }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      style={{ margin: "4px 0" }}
    >
      <CollapsibleTrigger
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          border: "none",
          background: "transparent",
          cursor: "pointer",
          fontSize: 11.5,
          color: "var(--agent-thinking)",
          padding: "2px 2px",
          width: "auto",
          height: "auto",
        }}
      >
        <span style={{ fontSize: 10, display: "inline-flex" }}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
        {done ? (
          t("agent.thought")
        ) : (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Spinner style={{ width: 10, height: 10, color: "var(--agent-thinking)" }} />
            {t("agent.thinking")}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div
          style={{
            fontSize: 12,
            fontStyle: "italic",
            color: "var(--text-tertiary)",
            lineHeight: 1.55,
            padding: "4px 8px",
            borderLeft: "2px solid var(--separator)",
            margin: "2px 0 6px 4px",
            whiteSpace: "pre-wrap",
          }}
        >
          {text}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** AI Elements-style reasoning shell. Legacy ThinkingBlock remains above. */
function ThinkingBlock({ text, done, rowKey, disclosureState }: {
  text: string; done: boolean; rowKey: string; disclosureState?: ChatDisclosure;
}) {
  // A live thought auto-collapses on completion. Remember that outcome even
  // if it finishes while the user is reading a different part of the list.
  const saved = disclosureState?.thoughts.get(rowKey);
  useEffect(() => {
    if (!done && !disclosureState?.thoughts.has(rowKey)) {
      disclosureState?.thoughts.set(rowKey, { open: true, streaming: true });
    }
  }, [disclosureState, rowKey, done]);
  if (!USE_AI_ELEMENTS_CHAT_PARTS) {
    return <LegacyThinkingBlock text={text} done={done} />;
  }
  return (
    <Reasoning
      isStreaming={!done}
      defaultOpen={saved?.streaming && done ? false : saved?.open ?? true}
      onOpenChange={(open) => disclosureState?.thoughts.set(rowKey, { open, streaming: !done })}
    >
      <ReasoningTrigger />
      <ReasoningContent>{text}</ReasoningContent>
    </Reasoning>
  );
}

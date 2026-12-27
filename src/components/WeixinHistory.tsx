"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessagesSquare, X } from "lucide-react";
import { getBackendKind, getPort } from "@/lib/backend/composition/container";
import type { WeixinRecord } from "@/lib/backend/ports";
import { useT } from "@/lib/i18n";
import { useModalFocus } from "@/hooks/useModalFocus";
import { useWorkspace } from "@/lib/workspace";

const stateLabels: Record<WeixinRecord["state"], string> = {
  queued: "settings.weixin.reply.queued", running: "settings.weixin.reply.busy",
  confirm: "settings.weixin.reply.confirm", unknown: "settings.weixin.reply.unknown",
  done: "settings.weixin.reply.done", failed: "settings.weixin.reply.failed", stopped: "settings.weixin.reply.stopped",
  awaiting_input: "settings.weixin.interaction.waiting",
  interaction_unavailable: "settings.weixin.interaction.unavailable",
  interaction_expired: "settings.weixin.interaction.expired",
  offline: "settings.weixin.menu.offline",
  waiting_target: "settings.weixin.menu.waitingTarget",
};

const forkErrorKeys: Record<string, string> = {
  busy: "weixin.history.forkBusy",
  forkUnavailable: "weixin.history.forkUnavailable",
  target: "weixin.history.forkUnavailable",
  forkStorage: "weixin.history.forkStorage",
  forkNetwork: "weixin.history.forkNetwork",
  forkUpgrade: "weixin.history.forkUpgrade",
};

function groupConversations(records: WeixinRecord[]) {
  const groups = new Map<string, WeixinRecord[]>();
  for (const record of records) {
    const key = JSON.stringify([record.serverProfileId, record.targetId, record.conversationId ?? `task-${record.id}`]);
    const turns = groups.get(key);
    if (turns) turns.push(record);
    else groups.set(key, [record]);
  }
  return Array.from(groups, ([key, turns]) => {
    turns.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    const latest = turns[turns.length - 1];
    const title = Array.from(turns[0].prompt.trim().replace(/\s+/g, " ")).slice(0, 64).join("") || latest.label;
    return { key, title, turns, latest, source: turns.find((turn) => turn.canFork) };
  }).sort((a, b) => b.latest.createdAt - a.latest.createdAt || b.latest.id - a.latest.id);
}

export function WeixinHistory() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState<WeixinRecord[]>();
  const [loading, setLoading] = useState(false);
  const [cursor, setCursor] = useState<{ before: number }>();
  const [more, setMore] = useState<number>();
  const [expanded, setExpanded] = useState<string>();
  const conversations = useMemo(() => groupConversations(records ?? []), [records]);
  const [error, setError] = useState("");
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [forkError, setForkError] = useState("");
  const close = useRef<HTMLButtonElement>(null);
  const title = useId();
  const onClose = () => { if (openingKey === null) setOpen(false); };
  const dialog = useModalFocus<HTMLDivElement>({ open, initialFocusRef: close, onEscape: onClose });
  const port = getPort("weixin");

  useEffect(() => {
    if (!open) return;
    let live = true;
    if (cursor === undefined) setRecords(undefined);
    setLoading(true);
    setMore(undefined);
    setError("");
    setForkError("");
    void (async () => {
      let before = cursor?.before;
      try {
        // Each page is at most 100 tasks. Bound automatic SSH work for large archives.
        for (let page = 0; page < 10; page++) {
          const limit = before;
          const items = await port.history(limit);
          if (!live) return;
          if (limit !== undefined && items.some((item) => item.id >= limit)) {
            throw new Error("historyCursor");
          }
          setRecords((prior) => [...(prior ?? []), ...items]);
          const last = items.at(-1);
          // The SSH service can return a short page when replies are large.
          if (!last || last.id <= 1) return;
          before = last.id;
        }
        setMore(before);
      } catch {
        if (!live) return;
        setError(before === undefined ? "settings.weixin.error.storage" : "weixin.history.incomplete");
        setMore(before);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [open, port, cursor]);

  const continueOnDesktop = async (record: WeixinRecord, key: string, name: string) => {
    if (openingKey !== null || useWorkspace.getState().switching) return;
    setOpeningKey(key);
    setForkError("");
    try {
      const fork = await port.forkSession(record.id, record.serverProfileId);
      await useWorkspace.getState().openWeixinFork(fork, t("weixin.history.forkTitle", { label: name }));
      setOpen(false);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      setForkError(t(forkErrorKeys[code] ?? "weixin.history.forkError"));
    } finally {
      setOpeningKey(null);
    }
  };

  if (getBackendKind() !== "desktop-tauri") return null;
  return (
    <>
      <button type="button" className="pi-row" onClick={() => {
        setRecords(undefined);
        setCursor(undefined);
        setExpanded(undefined);
        setOpen(true);
      }}
        style={{ display: "flex", alignItems: "center", gap: 8, width: "calc(100% - 12px)",
          margin: "3px 6px 0", padding: "6px 10px", borderRadius: 8, border: "none",
          color: "var(--text-tertiary)", background: "transparent", fontSize: 12, cursor: "pointer" }}>
        <MessagesSquare size={13} />
        {t("settings.weixin.history")}
      </button>
      {open && createPortal(
        <div onClick={onClose}
          style={{ position: "fixed", inset: 0, zIndex: 1000, display: "grid", placeItems: "center",
            padding: 24, background: "rgba(0,0,0,0.36)" }}>
          <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
            style={{ width: "min(100%, 600px)", maxHeight: "80vh", overflow: "auto",
              borderRadius: 16, padding: 20, color: "var(--text-primary)",
              background: "var(--bg-elevated, var(--bg-sunken))", border: "1px solid var(--separator)" }}>
            <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <h2 id={title} style={{ fontSize: 16, fontWeight: 600 }}>{t("settings.weixin.history")}</h2>
              <button ref={close} type="button" aria-label={t("common.close")} onClick={onClose} disabled={openingKey !== null}><X size={16} /></button>
            </header>
            {forkError && <p role="alert" style={{ marginBottom: 12 }}>{forkError}</p>}
            {records?.length === 0 && <p>{t("settings.weixin.reply.empty")}</p>}
            {conversations.map(({ key, title, latest, turns, source }) => (
              <section key={key} style={{ padding: "10px 0", borderTop: "1px solid var(--separator)", fontSize: 13 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <button type="button" className="pi-row" aria-expanded={expanded === key}
                    onClick={() => setExpanded(expanded === key ? undefined : key)}
                    style={{ flex: 1, minWidth: 0, textAlign: "left", padding: 6, background: "transparent",
                      border: 0, color: "inherit", cursor: "pointer", overflowWrap: "anywhere", borderRadius: 6 }}>
                    <strong>{expanded === key ? "▾ " : "▸ "}{title}</strong>
                    <span style={{ display: "block", marginTop: 4, color: "var(--text-secondary)", fontSize: 12 }}>
                      {latest.kind === "ssh" ? t("settings.weixin.ssh") : t("settings.weixin.reply.local")} · {latest.label}
                      {latest.state === "awaiting_input" && ` · ${t(stateLabels.awaiting_input)}`}
                      {" · "}{t("weixin.history.turns", { count: turns.length })} · {new Date(latest.createdAt).toLocaleString()}
                    </span>
                  </button>
                  {source && (
                    <button type="button" className="pi-row" title={t("weixin.history.forkHint")}
                      disabled={openingKey !== null} onClick={() => void continueOnDesktop(source, key, title)}
                      style={{ border: "1px solid var(--separator)", padding: "5px 9px", borderRadius: 6 }}>
                      {t(openingKey === key ? "common.loading" : "weixin.history.fork")}
                    </button>
                  )}
                </div>
                {expanded === key && turns.map((record) => (
                  <article key={record.id} style={{ padding: "10px 8px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    <div style={{ marginBottom: 6, color: "var(--text-secondary)", fontSize: 12 }}>
                      #{record.id} · {new Date(record.createdAt).toLocaleString()} · {t(stateLabels[record.state])}
                    </div>
                    <p style={{ fontWeight: 600 }}>{record.prompt}</p>
                    {record.answer && <p style={{ marginTop: 8, lineHeight: 1.6 }}>{record.answer}</p>}
                  </article>
                ))}
              </section>
            ))}
            {loading && <p role="status">{t("common.loading")}</p>}
            {error && <p role="alert">{t(error)}</p>}
            {more !== undefined && <button type="button" className="pi-row" onClick={() => setCursor({ before: more })}>
              {t("weixin.history.earlier")}
            </button>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

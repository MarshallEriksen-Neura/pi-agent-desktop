"use client";

import { useEffect, useId, useRef, useState } from "react";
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

function recordKey(record: WeixinRecord) {
  return `${record.serverProfileId ?? "desktop"}:${record.id}`;
}

export function WeixinHistory() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState<WeixinRecord[]>();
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
    setRecords(undefined);
    setError("");
    setForkError("");
    void port.history().then((items) => { if (live) setRecords(items); })
      .catch((cause: unknown) => {
        const code = cause instanceof Error ? cause.message : "";
        if (live) setError(forkErrorKeys[code] ?? "settings.weixin.error.storage");
      });
    return () => { live = false; };
  }, [open, port]);

  const continueOnDesktop = async (record: WeixinRecord) => {
    if (openingKey !== null || useWorkspace.getState().switching) return;
    setOpeningKey(recordKey(record));
    setForkError("");
    try {
      const fork = await port.forkSession(record.id, record.serverProfileId);
      await useWorkspace.getState().openWeixinFork(fork, t("weixin.history.forkTitle", { label: record.label }));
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
      <button type="button" className="pi-row" onClick={() => setOpen(true)}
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
            {error ? <p role="alert">{t(error)}</p>
              : records === undefined ? <p role="status">{t("common.loading")}</p>
                : records.length === 0 ? <p>{t("settings.weixin.reply.empty")}</p>
                  : records.map((record) => (
                    <details key={recordKey(record)} style={{ padding: "9px 0", borderTop: "1px solid var(--separator)", fontSize: 13 }}>
                      <summary style={{ cursor: "pointer", overflowWrap: "anywhere" }}>
                        #{record.id} · {record.kind === "ssh" ? t("settings.weixin.ssh") : t("settings.weixin.reply.local")} · {record.label}
                        {record.state === "awaiting_input" && ` · ${t(stateLabels.awaiting_input)}`}
                      </summary>
                      <div style={{ margin: "6px 0", color: "var(--text-secondary)" }}>
                        {new Date(record.createdAt).toLocaleString()}
                        {record.state !== "awaiting_input" && ` · ${t(stateLabels[record.state])}`}
                      </div>
                      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontWeight: 600 }}>{record.prompt}</p>
                      {record.answer && (
                        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", marginTop: 8 }}>{record.answer}</p>
                      )}
                      {record.canFork && (
                        <button type="button" className="pi-row" title={t("weixin.history.forkHint")}
                          disabled={openingKey !== null} onClick={() => void continueOnDesktop(record)}
                          style={{ marginTop: 8, border: "1px solid var(--separator)", padding: "5px 9px", borderRadius: 6 }}>
                          {t(openingKey === recordKey(record) ? "common.loading" : "weixin.history.fork")}
                        </button>
                      )}
                    </details>
                  ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

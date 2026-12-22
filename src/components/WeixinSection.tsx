"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Check, MessagesSquare, Monitor, Server, TriangleAlert } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { GroupRow, InsetGroup } from "@/components/settings-ui";
import { getBackendKind, getPort } from "@/lib/backend/composition/container";
import type { WeixinReplies, WeixinStatus, WeixinTarget } from "@/lib/backend/ports";
import type { WeixinPowerMode } from "@/lib/backend/ports/weixin";
import { useT, type TFunc } from "@/lib/i18n";
import { WeixinPendingQuestion } from "./WeixinPendingQuestion";
import { WeixinServerSettings } from "./WeixinServerSettings";

function replies(t: TFunc): WeixinReplies {
  return {
    help: t("settings.weixin.reply.help"),
    busy: t("settings.weixin.reply.busy"),
    ready: t("settings.weixin.reply.ready"),
    stopped: t("settings.weixin.reply.stopped"),
    fresh: t("settings.weixin.reply.fresh"),
    failed: t("settings.weixin.reply.failed"),
    invalid: t("settings.weixin.reply.invalid"),
    local: t("settings.weixin.reply.local"),
    tooLong: t("settings.weixin.reply.tooLong"),
    started: t("settings.weixin.reply.started"),
    queued: t("settings.weixin.reply.queued"),
    unknown: t("settings.weixin.reply.unknown"),
    confirm: t("settings.weixin.reply.confirm"),
    missing: t("settings.weixin.missing"),
    empty: t("settings.weixin.reply.empty"),
    elapsed: t("settings.weixin.reply.elapsed"),
    more: t("settings.weixin.reply.more"),
    done: t("settings.weixin.reply.done"),
    attachment: {
      attachmentReceiving: t("settings.weixin.attachmentReceiving"),
      attachmentPrompt: t("settings.weixin.attachmentPrompt"),
      attachmentTooLarge: t("settings.weixin.attachmentTooLarge"),
      attachmentFailed: t("settings.weixin.attachmentFailed"),
      attachmentUnavailable: t("settings.weixin.attachmentUnavailable"),
      attachmentCapacity: t("settings.weixin.attachmentCapacity"),
      attachmentQuestion: t("settings.weixin.attachmentQuestion"),
    },
    interaction: {
      waiting: t("settings.weixin.interaction.waiting"),
      unavailable: t("settings.weixin.interaction.unavailable"),
      expired: t("settings.weixin.interaction.expired"),
      choose: t("settings.weixin.interaction.choose"),
      text: t("settings.weixin.interaction.text"),
      confirm: t("settings.weixin.interaction.confirm", { code: "{code}" }),
      invalid: t("settings.weixin.interaction.invalid"),
      accepted: t("settings.weixin.interaction.accepted"),
      cancelled: t("settings.weixin.interaction.cancelled"),
      show: t("settings.weixin.interaction.show"),
      stale: t("settings.weixin.interaction.stale"),
    },
    menu: {
      sessions: t("settings.weixin.menu.sessions"),
      models: t("settings.weixin.menu.models"),
      choice: t("settings.weixin.menu.choice"),
      next: t("settings.weixin.menu.next"),
      back: t("settings.weixin.menu.back"),
      expired: t("settings.weixin.menu.expired"),
      changedSession: t("settings.weixin.menu.changedSession"),
      changedModel: t("settings.weixin.menu.changedModel"),
      emptySessions: t("settings.weixin.menu.emptySessions"),
      emptyModels: t("settings.weixin.menu.emptyModels"),
      failedModels: t("settings.weixin.menu.failedModels"),
      modelTimeout: t("settings.weixin.menu.modelTimeout"),
      untitled: t("settings.weixin.menu.untitled"),
      providers: t("settings.weixin.menu.providers"),
      useDefault: t("settings.weixin.menu.useDefault"),
      defaultModel: t("settings.weixin.menu.defaultModel"),
      dashboard: t("settings.weixin.menu.dashboard"),
      newSession: t("settings.weixin.menu.newSession"),
      workspaces: t("settings.weixin.menu.workspaces"),
      tasks: t("settings.weixin.menu.tasks"),
      status: t("settings.weixin.menu.status"),
      workspaceLabel: t("settings.weixin.menu.workspaceLabel"),
      sessionLabel: t("settings.weixin.menu.sessionLabel"),
      modelLabel: t("settings.weixin.menu.modelLabel"),
      statusLabel: t("settings.weixin.menu.statusLabel"),
      queue: t("settings.weixin.menu.queue"),
      latestResult: t("settings.weixin.menu.latestResult"),
      stop: t("settings.weixin.menu.stop"),
      loadingModels: t("settings.weixin.menu.loadingModels"),
      offline: t("settings.weixin.menu.offline"),
      online: t("settings.weixin.menu.online"),
      waitingTarget: t("settings.weixin.menu.waitingTarget"),
      routePrompt: t("settings.weixin.menu.routePrompt"),
      waitForTarget: t("settings.weixin.menu.waitForTarget"),
      routeFooter: t("settings.weixin.menu.routeFooter"),
    },
  };
}

export function WeixinSection() {
  const t = useT();
  const [selectedLocation, setLocation] = useState<"desktop" | "server">();
  const [owner, setOwner] = useState<string | undefined>();
  const reportOwner = useCallback((id: string | undefined) => setOwner(id), []);
  const location = selectedLocation ?? (owner ? "server" : "desktop");
  if (getBackendKind() === "browser-preview") return <WeixinDesktopSettings />;

  return (
    <>
      <InsetGroup header={t("settings.weixin.runtime.title")} footer={t("settings.weixin.runtime.detail")}>
        <GroupRow
          first
          icon={<Monitor size={15} />}
          title={t("settings.weixin.runtime.desktop")}
          detail={t("settings.weixin.runtime.desktopDetail")}
          trailing={location === "desktop" && <Check size={15} aria-hidden="true" style={{ color: "var(--accent)" }} />}
          onClick={() => setLocation("desktop")}
        />
        <GroupRow
          icon={<Server size={15} />}
          iconBg="var(--gray-1)"
          title={t("settings.weixin.runtime.server")}
          detail={t("settings.weixin.runtime.serverDetail")}
          trailing={location === "server" && <Check size={15} aria-hidden="true" style={{ color: "var(--accent)" }} />}
          onClick={() => setLocation("server")}
        />
      </InsetGroup>
      {location === "desktop"
        ? <WeixinDesktopSettings reportOwner={reportOwner} openServer={() => setLocation("server")} />
        : <WeixinServerSettings replies={replies(t)} owner={owner} />}
    </>
  );
}

function WeixinDesktopSettings({ reportOwner, openServer }: {
  reportOwner?: (id: string | undefined) => void;
  openServer?: () => void;
} = {}) {
  const t = useT();
  const port = getPort("weixin");
  const preview = getBackendKind() === "browser-preview";
  const [status, setStatus] = useState<WeixinStatus>();
  const [targets, setTargets] = useState<WeixinTarget[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [pin, setPin] = useState("");
  const [pending, setPending] = useState(false);
  const [remember, setRemember] = useState(true);
  const [editing, setEditing] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [catalogError, setCatalogError] = useState(false);
  const generation = useRef(0);
  const catalogGeneration = useRef(0);

  // A late status poll must never restore a QR code after disconnect.
  const run = useCallback(async (request: () => Promise<WeixinStatus>, poll = false) => {
    const id = ++generation.current;
    if (!poll) setPending(true);
    try {
      const next = await request();
      if (id !== generation.current) return;
      setStatus(next);
      if (next.phase !== "pin") setPin("");
      if (!poll && next.targetIds.length && next.phase !== "expired") {
        setSelected(next.targetIds);
      }
      setFailure((previous) => poll && previous === "detachedBusy" ? previous : undefined);
    } catch (error) {
      if (id !== generation.current) return;
      const code = error instanceof Error ? error.message : "";
      setFailure(["target", "auth", "storage", "busy", "detachedBusy", "managedRemotely"].includes(code) ? code : "request");
    } finally {
      if (id === generation.current && !poll) setPending(false);
    }
  }, []);

  const refresh = useCallback(() => {
    void run(() => port.status());
    const id = ++catalogGeneration.current;
    void port.targets().then((list) => {
      if (id !== catalogGeneration.current) return;
      setCatalogError(false);
      setTargets(list);
      setSelected((ids) => ids.filter((id) => list.some((item) => item.id === id)));
    }).catch(() => {
      if (id === catalogGeneration.current) setCatalogError(true);
    });
  }, [port, run]);

  useEffect(() => {
    refresh();
    return () => { generation.current++; catalogGeneration.current++; };
  }, [refresh]);

  const phase = status?.phase;
  const serverOwner = status?.serverProfileId || undefined;
  useEffect(() => {
    reportOwner?.(serverOwner);
  }, [reportOwner, serverOwner]);
  const binding = Boolean(status?.account);
  const canScan = phase === "idle" || phase === "expired" || phase === "reauth" || (phase === "error" && !binding);
  const editable = canScan || editing;
  const connected = phase === "connected" || phase === "retrying";
  useEffect(() => {
    if (preview || !phase || (canScan && phase !== "idle") || pending) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await run(() => port.status(), true);
      if (!stopped) timer = setTimeout(poll, connected ? 2500 : 1000);
    };
    timer = setTimeout(poll, connected ? 2500 : 1000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [phase, canScan, connected, pending, port, preview, run]);

  const error = failure ?? status?.error ?? (catalogError ? "target" : null);
  const visible = editable ? targets : status?.targetIds.map((id) =>
    targets.find((item) => item.id === id) ?? { id, label: t("settings.weixin.missing"), detail: "", kind: null }
  ) ?? [];
  const message = preview ? t("settings.weixin.preview")
    : serverOwner ? t("settings.weixin.error.managedRemotely")
    : connected && status?.awaitingInput ? t("settings.weixin.interaction.waiting")
    : phase ? t(`settings.weixin.phase.${phase}`) : failure ? null : t("common.loading");

  return (
    <>
      <InsetGroup
        header={t("settings.weixin.connection")}
        footer={!preview && t("settings.weixin.scope")}
        action={!preview && (
          <Button size="sm" variant="outline" disabled={pending} onClick={refresh}>
            {t("settings.weixin.refresh")}
          </Button>
        )}
      >
        <GroupRow
          first
          icon={<MessagesSquare size={15} />}
          iconBg="var(--success)"
          title={t("settings.category.weixin")}
          detail={<span role="status">{message}</span>}
          trailing={!preview && status && (serverOwner ? (
            <Button size="sm" variant="outline" onClick={openServer}>
              {t("settings.weixin.server.control")}
            </Button>
          ) : canScan ? (
            <Button size="sm" disabled={pending || catalogError || !selected.length}
              onClick={() => void run(() => port.connect(selected, replies(t), remember || binding))}>
              {t("settings.weixin.connect")}
            </Button>
          ) : phase === "paused" || phase === "error" ? (
            <Button size="sm" disabled={pending} onClick={() => void run(() => port.resume())}>
              {t("settings.weixin.resume")}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={pending}
              title={connected && binding ? t("settings.weixin.pauseHint") : undefined}
              onClick={() => void run(() => connected && !binding ? port.disconnect() : port.pause())}>
              {t(connected ? (binding ? "settings.weixin.pause" : "settings.weixin.disconnect") : "common.cancel")}
            </Button>
          ))}
        />
        {binding && status && (
          <>
            <GroupRow title={t("settings.weixin.account")} detail={status.account} />
            {status.lastReceivedAt != null && (
              <GroupRow title={t("settings.weixin.received")}
                detail={new Date(status.lastReceivedAt).toLocaleString()} />
            )}
            {status.lastSentAt != null && (
              <GroupRow title={t("settings.weixin.sent")}
                detail={new Date(status.lastSentAt).toLocaleString()} />
            )}
            {status.remembered && !serverOwner && (
              <GroupRow title={t("settings.weixin.autoConnect")} trailing={
                <input type="checkbox" aria-label={t("settings.weixin.autoConnect")}
                  checked={status.autoConnect} disabled={pending || status.busy || status.queued > 0}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    void run(() => port.configure(status.targetIds, enabled, replies(t)));
                  }} />
              } />
            )}
            <GroupRow title={t("settings.weixin.unlink")}
              detail={unlinking ? t("settings.weixin.unlinkDetail") : undefined}
              trailing={<Button size="sm" variant="outline" disabled={pending}
                onClick={() => {
                  if (unlinking) void run(async () => {
                    const next = await port.disconnect();
                    setUnlinking(false);
                    setEditing(false);
                    return next;
                  });
                  else setUnlinking(true);
                }}>{t(unlinking ? "common.confirm" : "settings.weixin.unlink")}</Button>} />
          </>
        )}
        {canScan && !binding && !preview && !serverOwner && (
          <GroupRow title={t("settings.weixin.remember")} trailing={
            <input type="checkbox" checked={remember} aria-label={t("settings.weixin.remember")}
              disabled={pending} onChange={(event) => setRemember(event.target.checked)} />
          } />
        )}
        {phase === "qr" && status?.qr && (
          <QRCodeSVG value={status.qr} size={224} level="L" marginSize={4}
            title={t("settings.weixin.connect")}
            style={{ display: "block", margin: "4px auto 16px", maxWidth: "100%", height: "auto" }} />
        )}
        {phase === "pin" && (
          <form style={{ display: "flex", gap: 10, padding: "4px 16px 14px" }}
            onSubmit={(event) => {
              event.preventDefault();
              if (pin && !pending) void run(() => port.pin(pin));
            }}>
            <input type="password" inputMode="numeric" autoComplete="one-time-code" maxLength={12}
              aria-label={t("settings.weixin.pin")} placeholder={t("settings.weixin.pin")}
              value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))}
              style={{ flex: 1, minWidth: 0, padding: "6px 10px", borderRadius: 8,
                background: "var(--bg-sunken)", color: "var(--text-primary)", fontSize: 14 }} />
            <Button size="sm" type="submit" disabled={pending || !pin}>{t("common.confirm")}</Button>
          </form>
        )}
        {error && error !== (serverOwner ? "managedRemotely" : null) && (
          <GroupRow icon={<TriangleAlert size={15} />} iconBg="var(--danger)"
            title={<span role="alert">{t("settings.category.weixin")}</span>}
            detail={t(`settings.weixin.error.${error}`)} />
        )}
      </InsetGroup>

      {!preview && !serverOwner && status?.question && (connected || phase === "restoring") && (
        <WeixinPendingQuestion key={`${status.question.taskId}/${status.question.revision}`}
          question={status.question} onReply={async (reply) => {
            try {
              await port.replyToQuestion(reply);
            } finally {
              void run(() => port.status(), true);
            }
          }} />
      )}

      {!preview && status?.power && (
        <InsetGroup header={t("settings.weixin.power.title")} footer={t("settings.weixin.power.detail")}>
          <GroupRow
            first
            title={t("settings.weixin.power.label")}
            detail={<span role="status">{t(`settings.weixin.power.state.${status.power.state}`)}</span>}
            trailing={
              <select
                aria-label={t("settings.weixin.power.label")}
                value={status.power.mode}
                disabled={pending || status.power.state === "unavailable"}
                onChange={(event) => {
                  const mode = event.target.value as WeixinPowerMode;
                  void run(async () => {
                    const power = await port.setPowerMode(mode);
                    return { ...(await port.status()), power };
                  });
                }}
                style={{
                  maxWidth: "46%", minHeight: 30, borderRadius: 8, padding: "3px 8px",
                  background: "var(--bg-sunken)", color: "var(--text-primary)", fontSize: 13,
                }}
              >
                <option value="off">{t("settings.weixin.power.mode.off")}</option>
                <option value="ac">{t("settings.weixin.power.mode.ac")}</option>
                <option value="always">{t("settings.weixin.power.mode.always")}</option>
              </select>
            }
          />
        </InsetGroup>
      )}

      {!preview && status && (
        <InsetGroup header={t("settings.weixin.targets")}
          action={binding && !canScan && !serverOwner && (
            <Button size="sm" variant="outline" disabled={pending || status.busy || status.queued > 0 || (editing && !selected.length)}
              onClick={() => {
                if (!editing) {
                  setSelected(status.targetIds.filter((id) => targets.some((target) => target.id === id)));
                  setEditing(true);
                } else void run(async () => {
                  const next = await port.configure(selected, status.autoConnect, replies(t));
                  setEditing(false);
                  return next;
                });
              }}>{t(editing ? "settings.weixin.saveTargets" : "settings.weixin.editTargets")}</Button>
          )}
          footer={t(editable ? "settings.weixin.pick" : "settings.weixin.locked")}>
          {!visible.length && <GroupRow first title={t("settings.weixin.empty")} />}
          {visible.map((target, i) => {
            const index = (editable ? selected : status.targetIds).indexOf(target.id);
            const active = target.id === status.activeId;
            const kind = target.kind === "local" ? t("settings.weixin.reply.local") : t("settings.weixin.ssh");
            return (
              <GroupRow key={target.id} first={i === 0}
                icon={target.kind === "local" ? <Monitor size={15} /> : <Server size={15} />}
                iconBg={target.kind === "local" ? "var(--accent)" : "var(--gray-1)"}
                title={`${index >= 0 ? `${index + 1}. ` : ""}${target.label}`}
                detail={target.kind && <span style={{ overflowWrap: "anywhere" }}>{kind} · {target.detail}</span>}
                onClick={editable && !pending && !serverOwner ? () => {
                  setSelected((ids) => ids.includes(target.id)
                    ? ids.filter((id) => id !== target.id) : [...ids, target.id]);
                } : undefined}
                trailing={index >= 0 && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--accent)" }}>
                    {editable && index === 0 && t("settings.weixin.default")}
                    {!editable && active && t(status.busy ? "settings.weixin.running" : "settings.weixin.current")}
                    {(editable || active) && <Check size={15} />}
                  </span>
                )}
              />
            );
          })}
        </InsetGroup>
      )}
      {connected && (
        <InsetGroup header={t("settings.weixin.commands")}>
          <div style={{ padding: "12px 16px", fontSize: 13, lineHeight: 1.7, color: "var(--text-primary)" }}>
            <div style={{ whiteSpace: "pre-line" }}>{t("settings.weixin.commandsDetail")}</div>
            <details style={{ marginTop: 6, color: "var(--text-secondary)" }}>
              <summary style={{ cursor: "pointer" }}>{t("settings.weixin.commandsMore")}</summary>
              <div style={{ paddingTop: 6, whiteSpace: "pre-wrap" }}>
                {t("settings.weixin.reply.help")}
              </div>
            </details>
          </div>
        </InsetGroup>
      )}
    </>
  );
}

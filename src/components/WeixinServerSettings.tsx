"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { QRCodeSVG } from "qrcode.react";
import { LoaderCircle } from "lucide-react";
import { GroupRow, InsetGroup } from "@/components/settings-ui";
import { WeixinPendingQuestion } from "@/components/WeixinPendingQuestion";
import { getPort } from "@/lib/backend/composition/container";
import type { RemotePiProfile } from "@/lib/backend/ports/execution-target";
import type {
  WeixinDesktopWorkerStatus,
  WeixinDesktopWorkspace,
  WeixinInstallProgress,
  WeixinReplies,
  WeixinServerAction,
  WeixinServerInput,
  WeixinServerStatus,
  WeixinSshWorkspace,
  WeixinTarget,
} from "@/lib/backend/ports/weixin";
import { useT } from "@/lib/i18n";

const fieldStyle = {
  minHeight: 32,
  padding: "6px 9px",
  border: "1px solid var(--separator)",
  borderRadius: 8,
  background: "var(--bg-sunken)",
  color: "var(--text-primary)",
  fontSize: 13,
} as const;

const errorCodes = new Set([
  "unsupported", "notInstalled", "unreachable", "serviceManager", "artifact",
  "uploadTimeout", "uploadFailed", "requestTimeout",
  "busy", "workspace", "pair", "auth", "storage", "managedRemotely", "protocol", "target", "desktopWorker",
]);

function errorCode(error: unknown) {
  const code = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return errorCodes.has(code) ? code : "request";
}

function workspacesFrom(text: string) {
  return [...new Set(text.split(/\r?\n/).map((value) => value.trim()).filter(Boolean))];
}

function absoluteServerPath(value: string) {
  return value.startsWith("/") && value.length <= 4096 && !/\p{Cc}/u.test(value);
}

function normalizeSshWorkspace(workspace: WeixinSshWorkspace): WeixinSshWorkspace {
  const label = workspace.label?.trim();
  const launcherPath = workspace.launcherPath?.trim();
  const piExecutable = workspace.piExecutable?.trim();
  return {
    host: workspace.host.trim(),
    path: workspace.path.trim(),
    ...(label && { label }),
    ...(launcherPath && { launcherPath }),
    ...(piExecutable && { piExecutable }),
  };
}

function validSshWorkspace(workspace: WeixinSshWorkspace) {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/.test(workspace.host)
    && absoluteServerPath(workspace.path)
    && (!workspace.launcherPath || absoluteServerPath(workspace.launcherPath))
    && (!workspace.piExecutable || workspace.piExecutable === "pi" || absoluteServerPath(workspace.piExecutable))
    && (!workspace.label || (new TextEncoder().encode(workspace.label).length <= 240 && !/\p{Cc}/u.test(workspace.label)));
}

const pairingPhases = new Set(["pairing", "starting", "qr", "scanned", "pin"]);
const reportedPhases = new Set([
  ...pairingPhases, "connected", "retrying", "reauth", "expired", "error",
  "paused", "restoring", "linked", "stopped",
]);

const phaseKeys: Record<string, string> = {
  pairing: "settings.weixin.phase.starting",
  linked: "settings.weixin.server.linked",
  stopped: "settings.weixin.server.stopped",
};

const INSTALL_POLL_INTERVAL = 600;
const INITIAL_INSTALL_PROGRESS: WeixinInstallProgress = { stage: "checking" };

function InstallProgress({ progress }: { progress: WeixinInstallProgress }) {
  const t = useT();
  const completed = progress.completedBytes;
  const total = progress.totalBytes;
  const hasBytes = typeof completed === "number" && Number.isFinite(completed) && completed >= 0;
  const hasTotal = typeof total === "number" && Number.isFinite(total) && total > 0;
  const percentage = hasBytes && hasTotal ? Math.min(100, Math.floor(completed * 100 / total)) : undefined;
  const formatMiB = (value: number) => (value / (1024 * 1024)).toFixed(1);
  const stage = t("settings.weixin.server.installProgress." + progress.stage);
  const byteText = hasBytes ? hasTotal
    ? t("settings.weixin.server.installProgress.transferred", { completed: formatMiB(completed), total: formatMiB(total) })
    : t("settings.weixin.server.installProgress.transferredUnknown", { completed: formatMiB(completed) })
    : undefined;
  return (
    <div style={{ borderTop: "1px solid var(--separator)", padding: "13px 16px 15px", display: "grid", gap: 9 }}>
      <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "center", gap: 9 }}>
        <LoaderCircle size={17} className="motion-safe:animate-spin" aria-hidden="true"
          style={{ color: "var(--accent)", flexShrink: 0 }} />
        <div style={{ minWidth: 0, flex: 1, display: "grid", gap: 3 }}>
          <div style={{ color: "var(--text-primary)", fontSize: 13 }}>{stage}</div>
        </div>
        {percentage !== undefined && <span style={{ color: "var(--text-secondary)", fontSize: 12, fontVariantNumeric: "tabular-nums" }}>{percentage}%</span>}
      </div>
      {percentage !== undefined && (
        <div role="progressbar" aria-label={stage} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}
          style={{ marginLeft: 26, height: 5, borderRadius: 999, background: "var(--separator)", overflow: "hidden" }}>
          <div className="motion-safe:transition-[width] motion-safe:duration-300"
            style={{ width: percentage + "%", height: "100%", borderRadius: 999, background: "var(--accent)" }} />
        </div>
      )}
      {byteText && <div style={{ marginLeft: 26, color: "var(--text-tertiary)", fontSize: 11, fontVariantNumeric: "tabular-nums" }}>{byteText}</div>}
    </div>
  );
}

interface DesktopSelection {
  previous?: WeixinDesktopWorkerStatus | null;
  selected: Array<{ id: string; label: string }>;
}

export function WeixinServerSettings({ replies, owner }: { replies: WeixinReplies; owner?: string }) {
  const t = useT();
  const profilesPort = getPort("remoteProfiles");
  const [profiles, setProfiles] = useState<RemotePiProfile[]>();
  const [profileError, setProfileError] = useState(false);
  const [profileId, setProfileId] = useState("");
  const [folders, setFolders] = useState("");
  const profile = profiles?.find((item) => item.id === profileId);

  useEffect(() => {
    let live = true;
    void profilesPort.list().then((list) => {
      if (!live) return;
      setProfiles(list);
      const initial = list.find((item) => item.id === owner) ?? (list.length === 1 ? list[0] : undefined);
      if (initial) {
        setProfileId(initial.id);
        setFolders(initial.remoteCwd ?? "");
      }
    }).catch(() => {
      if (live) setProfileError(true);
    });
    return () => { live = false; };
  }, [profilesPort, owner]);

  return (
    <>
      <InsetGroup header={t("settings.weixin.server.title")} footer={t("settings.weixin.server.footer")}>
        <GroupRow
          first
          title={t("settings.weixin.server.profile")}
          detail={profileError
            ? <span role="alert">{t("settings.weixin.server.profileError")}</span>
            : profiles?.length === 0 ? t("settings.weixin.server.noProfiles") : profile?.sshHost}
          trailing={
            <select
              aria-label={t("settings.weixin.server.profile")}
              style={{ ...fieldStyle, maxWidth: "52%" }}
              disabled={!profiles?.length}
              value={profileId}
              onChange={(event) => {
                const id = event.target.value;
                setProfileId(id);
                setFolders(profiles?.find((item) => item.id === id)?.remoteCwd ?? "");
              }}
            >
              <option value="">{t(profiles || profileError ? "settings.weixin.server.choose" : "common.loading")}</option>
              {profiles?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          }
        />
      </InsetGroup>
      {profile && (
        <ServerInstance key={profile.id} profileId={profile.id} owned={owner === profile.id}
          folders={folders} onFoldersChange={setFolders} replies={replies} />
      )}
    </>
  );
}

function ServerInstance({ profileId, owned, folders, onFoldersChange, replies }: {
  profileId: string;
  owned: boolean;
  folders: string;
  onFoldersChange: (folders: string) => void;
  replies: WeixinReplies;
}) {
  const t = useT();
  const port = getPort("weixin");
  const [status, setStatus] = useState<WeixinServerStatus>();
  const [pendingAction, setPending] = useState<WeixinServerAction>();
  const [installProgress, setInstallProgress] = useState<WeixinInstallProgress>();
  const pending = pendingAction ?? (installProgress ? "install" : undefined);
  const installing = pending === "install" || pending === "upgrade" || installProgress !== undefined;
  const [failure, setFailure] = useState<string>();
  const [pin, setPin] = useState("");
  const [editingFolders, setEditingFolders] = useState(false);
  const [sshFolders, setSshFolders] = useState<WeixinSshWorkspace[]>([]);
  const [desktopTargets, setDesktopTargets] = useState<WeixinTarget[]>([]);
  const [desktopWorker, setDesktopWorker] = useState<WeixinDesktopWorkerStatus | null>();
  const [desktopSelection, setDesktopSelection] = useState<string[]>([]);
  const generation = useRef(0);
  const mutation = useRef(false);
  const progressGeneration = useRef(0);

  const request = useCallback(async (
    action: WeixinServerAction,
    payload: Omit<WeixinServerInput, "profileId" | "action"> = {},
    poll = false,
    desktop?: DesktopSelection,
  ) => {
    if (mutation.current && action !== "cancelPair") {
      if (action === "answerQuestion") throw new Error("busy");
      return;
    }
    const id = ++generation.current;
    if (!poll) {
      mutation.current = true;
      setPending(action);
      if (action === "install" || action === "upgrade") {
        progressGeneration.current++;
        setInstallProgress(INITIAL_INSTALL_PROGRESS);
      }
    }
    try {
      let result: WeixinServerStatus;
      if (desktop?.selected.length) {
        const worker = await port.configureDesktopWorker(profileId, desktop.selected.map(({ id }) => id));
        const deviceId = worker.deviceId;
        if (!deviceId) throw new Error("desktopWorker");
        if (id === generation.current) setDesktopWorker(worker);
        const desktopWorkspaces = [
          ...(payload.desktopWorkspaces ?? []),
          ...desktop.selected.map(({ id, label }) => ({ deviceId, workspaceId: id, label })),
        ];
        result = await port.manageServer({ profileId, action, ...payload, desktopWorkspaces });
      } else {
        result = await port.manageServer({ profileId, action, ...payload });
      }
      if (id !== generation.current) return;
      setStatus(result);
      if (action === "status" && !poll) {
        progressGeneration.current++;
        setInstallProgress(result.installProgress ?? undefined);
      }
      if (result.phase !== "pin") setPin("");
      if (action === "configure" && !result.error) setEditingFolders(false);
      if (desktop && desktop.selected.length === 0 && desktop.previous?.profileId === profileId && !result.error) {
        const disabled = await port.configureDesktopWorker(profileId, []);
        if (id === generation.current) setDesktopWorker(disabled);
      }
      setFailure(undefined);
    } catch (error) {
      if (action === "answerQuestion") throw error;
      if (id === generation.current) setFailure(errorCode(error));
    } finally {
      if (id === generation.current && !poll) {
        mutation.current = false;
        if (action === "install" || action === "upgrade") {
          progressGeneration.current++;
          setInstallProgress(undefined);
        }
        setPending(undefined);
      }
    }
  }, [port, profileId]);

  useEffect(() => {
    void request("status");
    return () => {
      generation.current++;
      progressGeneration.current++;
      mutation.current = false;
    };
  }, [request]);

  useEffect(() => {
    let live = true;
    void port.targets().then((targets) => {
      if (live) setDesktopTargets(targets.filter(({ kind }) => kind === "local"));
    }).catch(() => undefined);
    void port.status().then(({ desktopWorker }) => {
      if (live) setDesktopWorker(desktopWorker);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [port]);

  // Progress is queried separately because normal management requests can wait for SSH.
  const trackInstallProgress = pendingAction === "status" || installing;
  useEffect(() => {
    if (!trackInstallProgress) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let observedInstall = false;
    const poll = async () => {
      const revision = progressGeneration.current;
      try {
        const result = await port.manageServer({ profileId, action: "installProgress" });
        if (live && revision === progressGeneration.current) {
          const progress = result.installProgress ?? undefined;
          if (!progress && observedInstall && !mutation.current) {
            void request("status");
          }
          observedInstall = Boolean(progress);
          setInstallProgress(progress);
        }
      } catch {
        // A transient progress query failure should not replace the operation's result.
      }
      if (live) timer = setTimeout(poll, INSTALL_POLL_INTERVAL);
    };
    timer = setTimeout(poll, INSTALL_POLL_INTERVAL);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [port, profileId, request, trackInstallProgress]);

  const pairing = pairingPhases.has(status?.phase ?? "");
  const running = status?.running === true;
  const awaitingInput = status?.awaitingInput === true;
  useEffect(() => {
    if ((!pairing && !running) || pending) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const interval = pairing || awaitingInput ? 1500 : 5000;
    const refresh = async () => {
      await request("status", {}, true);
      if (!stopped) timer = setTimeout(refresh, interval);
    };
    timer = setTimeout(refresh, interval);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [awaitingInput, pairing, pending, request, running]);
  const question = running ? status?.question : undefined;

  const workspaces = workspacesFrom(folders);
  const sshWorkspaces = sshFolders.map(normalizeSshWorkspace);
  const installedDesktopWorkspaces = status?.desktopWorkspaces ?? [];
  const desktopWorkspaces = installedDesktopWorkspaces.filter(({ deviceId, workspaceId }) => (
    deviceId !== desktopWorker?.deviceId || !desktopTargets.some(({ id }) => id === workspaceId)
  ));
  const selectedDesktopTargets = desktopTargets.filter(({ id }) => desktopSelection.includes(id));
  const workspaceCount = workspaces.length + sshWorkspaces.length + desktopWorkspaces.length + selectedDesktopTargets.length;
  const validLocalPaths = workspaces.every(absoluteServerPath);
  const validSshWorkspaces = sshWorkspaces.every(validSshWorkspace)
    && new Set(sshWorkspaces.map(({ host, path }) => JSON.stringify([host, path]))).size === sshWorkspaces.length;
  const validPaths = workspaceCount > 0 && workspaceCount <= 32 && validLocalPaths && validSshWorkspaces;
  const workspaceInput = { workspaces, sshWorkspaces, desktopWorkspaces, replies };
  const phase = status?.phase;
  const stateKey = !status ? failure ? "settings.weixin.server.unavailable" : "common.loading"
    : !status.available ? "settings.weixin.server.unavailable"
    : !status.installed ? "settings.weixin.server.notInstalled"
    : status.running ? status.awaitingInput ? "settings.weixin.interaction.waiting" : "settings.weixin.server.running"
    : "settings.weixin.server.stopped";
  const error = failure ?? status?.error;
  const mayPair = status?.installed && status.available && !pairing
    && !status.running && !status.enabled;
  const canStart = status?.installed && status.available && !status.running && !pairing
    && status.linked !== false && phase !== "reauth";
  const canStop = status?.running || status?.enabled || owned;
  const installedPaths = status?.workspaces ?? [];
  const installedSshWorkspaces = status?.sshWorkspaces ?? [];
  const workspaceError = !validLocalPaths ? "settings.weixin.server.invalidPath"
    : !validSshWorkspaces ? "settings.weixin.server.invalidSshWorkspace"
    : !validPaths ? "settings.weixin.server.workspaceCount"
    : undefined;
  const editing = !status?.installed || editingFolders;
  const fieldsDisabled = Boolean(pending && pending !== "status");
  const configureWorkspaces = (action: "install" | "configure") => {
    void request(action, workspaceInput, false, {
      previous: desktopWorker,
      selected: selectedDesktopTargets,
    });
  };
  const health = status?.workerHealth ?? [];
  const reachability = (kind: "local" | "ssh" | "desktop", detail: string) => {
    if (!running) return undefined;
    const item = health.find((item) => item.kind === kind && item.detail === detail);
    if (!item) return undefined;
    return t(item.online == null ? "settings.weixin.server.workerChecking"
      : item.online ? "settings.weixin.server.workerOnline" : "settings.weixin.server.workerOffline");
  };

  return (
    <>
      {editing ? (
        <InsetGroup
          header={t("settings.weixin.server.workspaces")}
          footer={t(validLocalPaths ? "settings.weixin.server.workspacesDetail" : "settings.weixin.server.invalidPath")}
          action={editingFolders && (
            <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => setEditingFolders(false)}>
              {t("common.cancel")}
            </Button>
          )}
        >
          <textarea
            aria-label={t("settings.weixin.server.workspaces")}
            rows={3}
            value={folders}
            onChange={(event) => onFoldersChange(event.target.value)}
            disabled={fieldsDisabled}
            style={{ ...fieldStyle, width: "calc(100% - 32px)", margin: "11px 16px", resize: "vertical" }}
          />
        </InsetGroup>
      ) : (
        <InsetGroup
          header={t("settings.weixin.server.workspaces")}
          footer={(status.running || status.enabled) && t("settings.weixin.server.editStopped")}
          action={status.available && !status.running && !status.enabled && !pairing && (
            <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => {
              onFoldersChange(installedPaths.join("\n"));
              setSshFolders(installedSshWorkspaces);
              setDesktopSelection(installedDesktopWorkspaces
                .filter(({ deviceId }) => deviceId === desktopWorker?.deviceId)
                .map(({ workspaceId }) => workspaceId));
              setEditingFolders(true);
            }}>{t("settings.weixin.editTargets")}</Button>
          )}
        >
          {installedPaths.length === 0 && installedSshWorkspaces.length === 0 && installedDesktopWorkspaces.length === 0 && (
            <GroupRow first title={t("settings.weixin.server.workspaceUnknown")} />
          )}
          {installedPaths.map((path, index) => (
            <GroupRow key={path} first={index === 0} title={path} detail={reachability("local", path)} />
          ))}
        </InsetGroup>
      )}
      {(editing || installedSshWorkspaces.length > 0) && (
        <InsetGroup
          header={t("settings.weixin.server.sshWorkspaces")}
          footer={editing && t(validSshWorkspaces ? "settings.weixin.server.sshWorkspacesDetail" : "settings.weixin.server.invalidSshWorkspace")}
          action={editing && (
            <Button size="sm" variant="outline" disabled={fieldsDisabled || workspaceCount >= 32}
              onClick={() => setSshFolders((items) => [...items, { host: "", path: "" }])}>
              {t("settings.weixin.server.addSshWorkspace")}
            </Button>
          )}
        >
          {editing ? sshFolders.map((entry, index) => (
            <fieldset
              key={index}
              disabled={fieldsDisabled}
              style={{ minWidth: 0, margin: 0, border: 0, padding: "10px 16px", display: "grid", gap: 8 }}
            >
              <legend style={{ padding: "0 4px", fontSize: 12, color: "var(--text-secondary)" }}>
                {t("settings.weixin.server.sshWorkspace")} {index + 1}
              </legend>
              {([
                ["host", "settings.weixin.server.sshAlias"],
                ["path", "settings.weixin.server.sshPath"],
                ["label", "settings.weixin.server.sshLabel"],
                ["launcherPath", "settings.weixin.server.sshLauncherPath"],
                ["piExecutable", "settings.weixin.server.sshPiExecutable"],
              ] as const).map(([key, name]) => (
                <label key={key} style={{ display: "grid", gap: 3, fontSize: 12, color: "var(--text-secondary)" }}>
                  {t(name)}
                  <input
                    type="text"
                    value={entry[key] ?? ""}
                    autoComplete="off"
                    spellCheck={false}
                    style={fieldStyle}
                    onChange={(event) => {
                      const value = event.target.value;
                      setSshFolders((items) => items.map((item, position) => (
                        position === index ? { ...item, [key]: value } : item
                      )));
                    }}
                  />
                </label>
              ))}
              <div style={{ justifySelf: "end" }}>
                <Button size="sm" variant="outline" onClick={() => setSshFolders((items) => items.filter((_, position) => position !== index))}>
                  {t("settings.weixin.server.removeSshWorkspace")}
                </Button>
              </div>
            </fieldset>
          )) : installedSshWorkspaces.map(({ host, path, label }, index) => (
            <GroupRow key={JSON.stringify([host, path])} first={index === 0} title={label || host}
              detail={[label && host, path, reachability("ssh", `${host}:${path}`)].filter(Boolean).join(" · ")} />
          ))}
        </InsetGroup>
      )}
      {((editing && desktopTargets.length > 0) || installedDesktopWorkspaces.length > 0) && (
        <InsetGroup header={t("settings.weixin.server.desktopWorkspaces")}
          footer={editing && t("settings.weixin.server.desktopWorkspacesDetail")}>
          {editing && desktopTargets.map(({ id, label, detail }, index) => (
            <GroupRow key={id} first={index === 0} title={label} detail={detail} trailing={
              <input
                type="checkbox"
                aria-label={label}
                checked={desktopSelection.includes(id)}
                disabled={fieldsDisabled || (!desktopSelection.includes(id) && workspaceCount >= 32)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setDesktopSelection((items) => checked ? [...items, id] : items.filter((item) => item !== id));
                }}
              />
            } />
          ))}
          {(editing ? desktopWorkspaces : installedDesktopWorkspaces)
            .map(({ deviceId, workspaceId, label }, index) => (
              <GroupRow key={JSON.stringify([deviceId, workspaceId])}
                first={(!editing || desktopTargets.length === 0) && index === 0}
                title={label} detail={reachability("desktop", `${deviceId}:${workspaceId}`)} />
            ))}
        </InsetGroup>
      )}
      {editingFolders && (
        <InsetGroup>
            <GroupRow
              first
              title={t("settings.weixin.server.saveWorkspaces")}
              detail={workspaceError && t(workspaceError)}
              trailing={
                <Button size="sm" disabled={Boolean(pending) || !validPaths}
                  onClick={() => configureWorkspaces("configure")}>
                  {t("settings.weixin.server.saveWorkspaces")}
                </Button>
              }
            />
        </InsetGroup>
      )}
      <InsetGroup
        header={t("settings.weixin.server.service")}
        action={
          <Button size="sm" variant="outline" disabled={Boolean(pending)} onClick={() => void request("status")}>
            {t("settings.weixin.refresh")}
          </Button>
        }
      >
        <GroupRow first title={t("settings.weixin.server.state")} detail={
          <span role="status" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {pending === "status" && !installing && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />}
            {t(installing ? pending === "upgrade" ? "settings.weixin.server.installProgress.upgrade" : "settings.weixin.server.installProgress.active" : stateKey)}
          </span>
        } />
        {installing && <InstallProgress progress={installProgress ?? INITIAL_INSTALL_PROGRESS} />}
        {status?.version && <GroupRow title={t("settings.weixin.server.version")} detail={status.version} />}
        {status?.bootEnabled != null && (
          <GroupRow
            title={t("settings.weixin.server.boot")}
            detail={t(status.linger === false && status.running ? "settings.weixin.server.noLinger"
              : status.bootEnabled ? "settings.weixin.server.enabled" : "settings.weixin.server.disabled")}
          />
        )}
        {status?.installed && ((phase && reportedPhases.has(phase)) || status.linked) && (
          <GroupRow
            title={t("settings.weixin.connection")}
            detail={<span role="status">{t(
              phase && reportedPhases.has(phase) ? phaseKeys[phase] ?? `settings.weixin.phase.${phase}`
              : "settings.weixin.server.linked",
            )}</span>}
          />
        )}
        {status?.available && !status.installed && (
          <GroupRow
            title={t("settings.weixin.server.install")}
            detail={workspaceError && t(workspaceError)}
            trailing={
              <Button size="sm" disabled={Boolean(pending) || !validPaths}
                onClick={() => configureWorkspaces("install")}>
                {installing && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />}
                {t("settings.weixin.server.install")}
              </Button>
            }
          />
        )}
        {mayPair && !editingFolders && (
          <GroupRow
            title={t("settings.weixin.server.pair")}
            detail={t("settings.weixin.server.pairDetail")}
            trailing={
              <Button size="sm" disabled={Boolean(pending)} onClick={() => void request("pair", { replies })}>
                {t(status.linked ? "settings.weixin.server.repair" : "settings.weixin.connect")}
              </Button>
            }
          />
        )}
        {(pairing || pending === "pair") && (
          <GroupRow title={t("settings.weixin.server.pair")} trailing={
            <Button size="sm" variant="outline" disabled={pending === "cancelPair"}
              onClick={() => void request("cancelPair")}>
              {t("common.cancel")}
            </Button>
          } />
        )}
        {pairing && status?.qr && (
          <QRCodeSVG
            value={status.qr}
            size={224}
            level="L"
            marginSize={4}
            title={t("settings.weixin.server.pair")}
            style={{ display: "block", margin: "4px auto 16px", maxWidth: "100%", height: "auto" }}
          />
        )}
        {phase === "pin" && (
          <form
            style={{ display: "flex", gap: 10, padding: "4px 16px 14px" }}
            onSubmit={(event) => {
              event.preventDefault();
              if (pin && !pending) void request("pin", { pin });
            }}
          >
            <input
              type="password"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              aria-label={t("settings.weixin.pin")}
              value={pin}
              onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))}
              style={{ ...fieldStyle, flex: 1, minWidth: 0 }}
            />
            <Button size="sm" type="submit" disabled={Boolean(pending) || !pin}>{t("common.confirm")}</Button>
          </form>
        )}
        {status?.installed && status.available && !pairing && !editingFolders && (
          <GroupRow
            title={t("settings.weixin.server.control")}
            trailing={
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 6 }}>
                {canStop && (
                  <Button size="sm" variant="outline" disabled={Boolean(pending)}
                    onClick={() => void request("stop")}>{t("settings.weixin.server.stop")}</Button>
                )}
                {canStart && (
                  <Button size="sm" variant="outline" disabled={Boolean(pending)}
                    onClick={() => void request("start")}>{t("settings.weixin.server.start")}</Button>
                )}
                {status.upgradeAvailable && (
                  <Button size="sm" variant="outline" disabled={Boolean(pending)}
                    onClick={() => void request("upgrade")}>
                    {pending === "upgrade" && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />}
                    {t("settings.weixin.server.upgrade")}
                  </Button>
                )}
              </div>
            }
          />
        )}
        {error && !(error === "notInstalled" && status?.available && !status.installed) && (
          <GroupRow
            title={<span role="alert">{t("settings.weixin.server.operationFailed")}</span>}
            detail={t(`settings.weixin.server.error.${errorCode(error)}`)}
          />
        )}
      </InsetGroup>
      {question && (
        <WeixinPendingQuestion
          key={`${question.taskId}/${question.revision}`}
          question={question}
          onReply={(questionReply) => request("answerQuestion", { questionReply })}
        />
      )}
    </>
  );
}

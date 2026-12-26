"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, LoaderCircle, Plug, Server, Square } from "lucide-react";
import { getPort } from "@/lib/backend/composition/container";
import type { RemoteTaskReport } from "@/lib/backend/ports/remote-profiles";
import {
  canStopRemoteTask,
  deriveRemoteConnectionState,
  isReattachable,
  type RemoteConnectionState,
} from "@/lib/pi/remote-connection-state";
import { useExtUi } from "@/lib/pi/ext-ui";
import { invalidateRemoteTaskControl, remoteTaskStopController, takeRemoteTaskControl, useRemoteTaskControl } from "@/lib/pi/remote-task-control";
import { useSessions } from "@/lib/pi/sessions";
import { usePi } from "@/lib/pi/store";
import { useT } from "@/lib/i18n";

/**
 * The state of a detached remote task, and the two actions it needs.
 *
 * Exists because the desktop previously had one notion of "connected", which cannot
 * express a detached task: the channel and the work have separate lifetimes. Closing the
 * attach is not stopping the task, and a task can be running with nothing attached.
 *
 * The `lost` state is the one this is really for. It means *we do not know* — the local
 * transport gave up at a measured 24.2s while a partitioned pi keeps running until sshd's
 * 7200s keepalive notices, so anything that displayed a guess would be wrong for up to two
 * hours. The only way out is to ask the host, which is what Check does.
 */
export function RemoteTaskBadge() {
  const t = useT();
  const binding = useSessions((state) => state.executionBinding);
  const status = usePi((state) => state.status);
  const detachReason = usePi((state) => state.detachReason);
  const activeId = useSessions((state) => state.activeId);
  const control = useRemoteTaskControl((state) => activeId ? state.tasks[activeId] : undefined);
  const [report, setReport] = useState<{ task: string; value: RemoteTaskReport }>();
  const [busy, setBusy] = useState<"check" | "stop" | "control" | null>(null);

  const remoteTaskId = binding.kind === "ssh" ? binding.remoteTaskId : null;
  const profileId = binding.kind === "ssh" ? binding.profileId : null;
  const expectedServerId = binding.kind === "ssh" ? binding.expectedServerId : undefined;
  const profileRevision = binding.kind === "ssh" ? binding.profileRevision : undefined;
  const taskKey = JSON.stringify([profileId, profileRevision, expectedServerId, remoteTaskId]);
  // A local `--attach` child is running exactly while pi's status is live.
  const channelOpen = status === "ready" || status === "running";

  // A fresh channel makes any earlier report obsolete: it described a task nobody was
  // attached to, and now something is.
  useEffect(() => {
    setReport(undefined);
  }, [channelOpen, taskKey]);

  const check = useCallback(async () => {
    if (!profileId || !remoteTaskId) return;
    setBusy("check");
    try {
      const result = await getPort("remoteProfiles").taskStatus(profileId, remoteTaskId, expectedServerId, profileRevision);
      setReport({ task: taskKey, value: result });
    } catch (error) {
      useExtUi.getState().pushToast(String(error), "error", 7000);
    } finally {
      setBusy(null);
    }
  }, [profileId, remoteTaskId, expectedServerId, profileRevision, taskKey]);

  if (!remoteTaskId || !profileId) return null;

  const state = deriveRemoteConnectionState({
    channelOpen,
    detachReason,
    report: report?.task === taskKey ? report.value : undefined,
  });
  const takeControl = async () => {
    if (!activeId) return;
    setBusy("control");
    try {
      await takeRemoteTaskControl(activeId, control === "occupied");
    } catch {
      useExtUi.getState().pushToast(t("remoteAgent.control.failed"), "warning", 5000);
    } finally {
      setBusy(null);
    }
  };
  const stopTask = async () => {
    setBusy("stop");
    try {
      const controllerId = activeId ? remoteTaskStopController(activeId) : undefined;
      if (expectedServerId && !controllerId) throw new Error(t("remoteAgent.control.required"));
      const stopped = await getPort("remoteProfiles").stopTask(profileId, remoteTaskId, expectedServerId, profileRevision, controllerId);
      setReport({ task: taskKey, value: stopped });
      useExtUi
        .getState()
        .pushToast(t("remoteAgent.task.stopped", { code: String(stopped.exitCode ?? "—") }), "info", 5000);
    } catch (error) {
      if (activeId && String(error).includes("taskControlRequired")) {
        invalidateRemoteTaskControl(activeId);
        useExtUi.getState().pushToast(t("remoteAgent.control.required"), "warning", 5000);
      } else {
        useExtUi.getState().pushToast(String(error), "error", 7000);
      }
    } finally {
      setBusy(null);
    }
  };

  const tone = TONES[state];
  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "3px 8px",
        borderRadius: 999,
        border: `1px solid ${tone}`,
        fontFamily: "var(--font-ui)",
        fontSize: 11,
        color: tone,
      }}
      title={t(`remoteAgent.task.${state}.hint`)}
    >
      {busy !== null ? (
        <LoaderCircle size={11} className="animate-spin" />
      ) : state === "lost" ? (
        <AlertTriangle size={11} />
      ) : state === "orphaned" ? (
        <Plug size={11} />
      ) : (
        <Server size={11} />
      )}
      <span>{t(`remoteAgent.task.${state}`)}</span>
      {/* Only offered when it would tell us something new. While the channel is open the
          answer is already visible, and asking would be a round trip for nothing. */}
      {!channelOpen && isReattachable(state) && (
        <button onClick={() => void check()} disabled={busy !== null} style={actionStyle}>
          {t("remoteAgent.task.check")}
        </button>
      )}
      {control && (
        <span role="status">
          {t(control === "owned" ? "remoteAgent.control.owned"
            : control === "checking" ? "remoteAgent.control.checking"
            : control === "unavailable" ? "remoteAgent.control.unavailable"
            : control === "externalOwner" ? "remoteAgent.control.externalOwner"
            : "remoteAgent.control.readOnly")}
        </span>
      )}
      {(control === "available" || control === "occupied") && (
        <button onClick={() => void takeControl()} disabled={busy !== null} style={actionStyle}>
          {t(control === "occupied" ? "remoteAgent.control.takeover" : "remoteAgent.control.acquire")}
        </button>
      )}
      {status === "disconnected" && activeId && expectedServerId && (
        <button
          onClick={() => void useSessions.getState().switchSession(activeId)}
          disabled={busy !== null}
          style={actionStyle}
        >
          {t(state === "exited" ? "remoteAgent.control.resume" : "remoteAgent.control.reconnect")}
        </button>
      )}
      {canStopRemoteTask(state) && (!expectedServerId || control === "owned") && (
        <button
          onClick={() => void stopTask()}
          disabled={busy !== null}
          title={t("remoteAgent.task.stopHint")}
          style={actionStyle}
        >
          <Square size={9} />
          {t("remoteAgent.task.stop")}
        </button>
      )}
    </div>
  );
}

/**
 * `orphaned` is not a warning colour on purpose: a task running with nothing attached is a
 * normal, recoverable state — reattaching is exactly what the cursor exists for. Only
 * `lost`, where the remote state is genuinely unknown, gets the warning tone.
 */
const TONES: Record<RemoteConnectionState, string> = {
  running: "var(--accent)",
  lost: "var(--warning)",
  exited: "var(--text-tertiary)",
  orphaned: "var(--accent)",
};

const actionStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 3,
  border: "none",
  background: "transparent",
  color: "inherit",
  font: "inherit",
  textDecoration: "underline",
  cursor: "pointer",
  padding: 0,
};

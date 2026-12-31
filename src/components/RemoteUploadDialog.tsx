"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@appica/ui-react/dialog";
import { Button } from "@appica/ui-react/button";
import { CheckCircle2, LoaderCircle, XCircle } from "lucide-react";
import { getPort } from "@/lib/backend/composition/container";
import type { RemotePiProfile } from "@/lib/backend/ports/execution-target";
import type { RemoteUploadProgress, RemoteUploadResult } from "@/lib/backend/ports/remote-profiles";
import { useFileIndex } from "@/lib/file-index";
import { useT, type MsgKey } from "@/lib/i18n";
import { useSessions } from "@/lib/pi/sessions";
import { useWorkspace } from "@/lib/workspace";
import { RemoteFolderPicker } from "./RemoteFolderPicker";

export interface RemoteUploadTarget {
  profile: Pick<RemotePiProfile, "id" | "revision" | "sshHost">;
  initialPath?: string;
  expectedServerId?: string;
}

const errorMessages: Record<string, MsgKey> = {
  uploadBusy: "remoteAgent.upload.busy",
  uploadDropExpired: "remoteAgent.upload.dropExpired",
  uploadDirectory: "remoteAgent.upload.directory",
  uploadLocalRead: "remoteAgent.upload.readFailed",
  uploadInvalidPath: "remoteAgent.upload.invalidPath",
  uploadProfileChanged: "remoteAgent.upload.changed",
  uploadLauncherOutdated: "remoteAgent.upload.outdated",
  uploadTransport: "remoteAgent.upload.transport",
  uploadTimeout: "remoteAgent.upload.timeout",
  uploadCancelled: "remoteAgent.upload.cancelled",
  uploadDesktopOnly: "remoteAgent.upload.desktopOnly",
  workspaceNotFound: "remoteAgent.upload.missing",
  workspaceNotADirectory: "remoteAgent.upload.missing",
  workspacePermissionDenied: "remoteAgent.upload.permission",
  workspaceSymlinkRejected: "remoteAgent.upload.symlink",
  workspaceExists: "remoteAgent.upload.exists",
  workspaceUploadMismatch: "remoteAgent.upload.mismatch",
  workspaceWriteFailed: "remoteAgent.upload.writeFailed",
  serverIdentityChanged: "session.remoteHostChanged",
};

export function RemoteUploadDialog({
  profile, initialPath, expectedServerId, droppedPaths, onClose,
}: RemoteUploadTarget & { droppedPaths?: string[]; onClose: () => void }) {
  const t = useT();
  const targetId = `ssh:${profile.id}` as const;
  const [directory, setDirectory] = useState(initialPath);
  const [choosing, setChoosing] = useState(!droppedPaths);
  const [busy, setBusy] = useState(Boolean(droppedPaths));
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<RemoteUploadProgress | null>(null);
  const [results, setResults] = useState<RemoteUploadResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);

  const message = (code: string) => t(Object.hasOwn(errorMessages, code)
    ? errorMessages[code] : "remoteAgent.upload.failed");
  const upload = useCallback(async (path: string, paths?: string[]) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setDirectory(path);
    setChoosing(false);
    setBusy(true);
    setCancelling(false);
    setProgress(null);
    setError(null);
    setResults([]);
    try {
      const batch = await getPort("remoteProfiles").uploadFiles({
        profileId: profile.id,
        profileRevision: profile.revision,
        expectedServerId,
        directory: path,
        ...(paths ? { droppedPaths: paths } : {}),
        dialogTitle: t("remoteAgent.upload.picker", { host: profile.sshHost, path }),
      }, (next) => {
        if (active.current === controller) setProgress(next);
      }, controller.signal);
      setResults(batch);
      if (batch.length === 0) setChoosing(true);
      const workspace = useWorkspace.getState();
      const binding = useSessions.getState().executionBinding;
      if (batch.some((item) => !item.errorCode) && workspace.targetId === targetId &&
          binding.kind === "ssh" && binding.profileId === profile.id &&
          binding.profileRevision === profile.revision &&
          (!expectedServerId || binding.expectedServerId === expectedServerId)) {
        useFileIndex.getState().invalidate();
        void workspace.refreshDir(path);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      active.current = null;
      setBusy(false);
    }
  }, [profile, expectedServerId, targetId, t]);

  const started = useRef(false);
  useEffect(() => {
    if (!droppedPaths || !initialPath || started.current) return;
    // Ignore the discarded mount in Strict Mode. Each native drop is single-use.
    let disposed = false;
    queueMicrotask(() => {
      if (disposed || started.current) return;
      started.current = true;
      void upload(initialPath, droppedPaths);
    });
    return () => { disposed = true; };
  }, [droppedPaths, initialPath, upload]);

  return (
    <Dialog open disablePointerDismissal onOpenChange={(open) => {
      if (!open && !active.current) onClose();
    }}>
      <DialogContent
        data-remote-upload=""
        closeButton={false}
        className="material"
        style={{
          width: 460, maxWidth: "90vw", maxHeight: "88vh", overflowY: "auto",
          padding: 20, gap: 12, background: "var(--material-regular)",
          border: "1px solid var(--separator)", borderRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-lg)", fontSize: 13, overflowWrap: "anywhere",
        }}
      >
        <DialogTitle>{t("remoteAgent.upload.title")}</DialogTitle>
        <DialogDescription>{t(choosing ? "remoteAgent.upload.hint" : "remoteAgent.upload.noOverwrite")}</DialogDescription>
        {choosing ? (
          <RemoteFolderPicker
            targetId={targetId}
            initialPath={directory}
            hostLabel={profile.sshHost}
            chooseLabel={t("remoteAgent.upload.choose")}
            onCancel={onClose}
            onChoose={(path) => void upload(path)}
          />
        ) : (
          <>
            <div style={{ fontFamily: "var(--font-mono)", color: "var(--text-secondary)" }}>
              {profile.sshHost}:{directory}
            </div>
            {busy && (
              <div role="status" style={{ display: "grid", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <LoaderCircle className="animate-spin" size={14} style={{ flexShrink: 0 }} />
                  {cancelling ? t("remoteAgent.upload.cancelling") : progress
                    ? t(`remoteAgent.upload.${progress.stage}`, { ...progress })
                    : t("remoteAgent.upload.preparing")}
                </div>
                {progress && progress.stage !== "verifying" && (
                  <progress value={progress.percent} max={100} aria-label={progress.name}
                    style={{ width: "100%", accentColor: "var(--accent)" }} />
                )}
              </div>
            )}
            {error && <div role="alert" style={{ color: "var(--danger)" }}>{message(error)}</div>}
            {results.length > 0 && (
              <div role="status" style={{ display: "grid", gap: 10, maxHeight: 240, overflowY: "auto" }}>
                {results.map(({ name, errorCode }, index) => (
                  <div key={index} style={{ display: "flex", alignItems: "start", gap: 8 }}>
                    {errorCode
                      ? <XCircle size={16} style={{ flexShrink: 0, color: "var(--danger)" }} />
                      : <CheckCircle2 size={16} style={{ flexShrink: 0, color: "var(--success)" }} />}
                    <div>
                      <strong>{name}</strong>
                      <div style={{ color: errorCode ? "var(--danger)" : "var(--text-secondary)" }}>
                        {errorCode ? message(errorCode) : t("remoteAgent.upload.uploaded")}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              {busy ? (
                <Button size="sm" variant="outline" disabled={cancelling} onClick={() => {
                  setCancelling(true);
                  active.current?.abort();
                }}>
                  {t("common.cancel")}
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="outline" onClick={() => setChoosing(true)}>
                    {t("remoteAgent.upload.chooseAgain")}
                  </Button>
                  <Button size="sm" onClick={onClose}>{t("common.done")}</Button>
                </>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

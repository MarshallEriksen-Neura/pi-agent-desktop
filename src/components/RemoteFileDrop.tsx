"use client";

import { useEffect, useState } from "react";
import { Upload } from "lucide-react";
import { getPort } from "@/lib/backend/composition/container";
import type { ExecutionBinding } from "@/lib/backend/ports/execution-target";
import { t, useT } from "@/lib/i18n";
import { useExtUi } from "@/lib/pi/ext-ui";
import { useSessions } from "@/lib/pi/sessions";
import { normalizeRemoteDir } from "@/lib/remote-path-draft";
import { useWorkspace } from "@/lib/workspace";
import { RemoteUploadDialog, type RemoteUploadTarget } from "./RemoteUploadDialog";

type SshTarget = Extract<ExecutionBinding, { kind: "ssh" }>;

function currentTarget(): SshTarget | null {
  const binding = useSessions.getState().executionBinding;
  const workspace = useWorkspace.getState();
  if (binding.kind !== "ssh" || workspace.switching ||
      workspace.targetId !== `ssh:${binding.profileId}` || !binding.remoteCwd.startsWith("/")) return null;
  const remoteCwd = normalizeRemoteDir(binding.remoteCwd);
  if (workspace.root && normalizeRemoteDir(workspace.root) !== remoteCwd) return null;
  return { ...binding, remoteCwd };
}

function sameTarget(a: SshTarget | null, b: SshTarget) {
  return a?.profileId === b.profileId && a.profileRevision === b.profileRevision &&
    a.hostAlias === b.hostAlias && a.remoteCwd === b.remoteCwd && a.expectedServerId === b.expectedServerId;
}

/** A native drag covers the whole main window, including the terminal. */
export function RemoteFileDrop() {
  const translate = useT();
  const [hover, setHover] = useState<SshTarget | null>(null);
  const [batch, setBatch] = useState<(RemoteUploadTarget & { droppedPaths: string[] }) | null>(null);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let entered: SshTarget | null | undefined;
    const clear = () => {
      entered = undefined;
      setHover(null);
    };
    const subscription = getPort("fileDrop").onDrag((event) => {
      if (disposed) return;
      if (event.type === "leave") return clear();
      if (event.type === "over" && entered !== undefined) return;
      if (document.querySelector("[data-remote-upload]")) {
        if (event.type === "drop") useExtUi.getState().pushToast(t("remoteAgent.upload.busy"), "info");
        return clear();
      }
      const target = currentTarget();
      if (event.type !== "drop") {
        entered = target;
        setHover(target);
        return;
      }
      const previous = entered;
      clear();
      if (!event.paths.length) return;
      if (!target || (previous !== undefined && !sameTarget(previous, target))) {
        useExtUi.getState().pushToast(t("remoteAgent.upload.dropChanged"), "error");
        return;
      }
      setBatch((active) => active ?? {
        profile: { id: target.profileId, revision: target.profileRevision, sshHost: target.hostAlias },
        expectedServerId: target.expectedServerId,
        initialPath: target.remoteCwd,
        droppedPaths: event.paths,
      });
    });
    void subscription.then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch((error) => console.warn("Remote file drop is unavailable", error));
    return () => { disposed = true; stop?.(); };
  }, []);

  if (batch) return <RemoteUploadDialog {...batch} onClose={() => setBatch(null)} />;
  if (!hover) return null;
  return (
    <div role="status" style={{
      position: "fixed", inset: 10, zIndex: 10000, pointerEvents: "none",
      display: "grid", placeItems: "center", borderRadius: "var(--radius-lg)",
      border: "2px dashed var(--accent)", background: "var(--accent-soft)",
    }}>
      <div className="material" style={{
        display: "grid", justifyItems: "center", gap: 8, padding: "22px 28px",
        maxWidth: "80vw", textAlign: "center", overflowWrap: "anywhere",
        background: "var(--material-regular)", borderRadius: "var(--radius-lg)", boxShadow: "var(--shadow-lg)",
      }}>
        <Upload size={26} color="var(--accent)" />
        <strong>{translate("remoteAgent.upload.drop")}</strong>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>{hover.hostAlias}:{hover.remoteCwd}</span>
        <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>{translate("remoteAgent.upload.noOverwrite")}</span>
      </div>
    </div>
  );
}

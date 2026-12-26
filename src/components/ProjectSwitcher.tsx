"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, FolderOpen, Folder, Check, Server, X } from "lucide-react";
import { useWorkspace, projectName } from "@/lib/workspace";
import { LOCAL_WORKSPACE_TARGET } from "@/lib/workspace-target";
import { RemoteFolderPicker } from "./RemoteFolderPicker";
import { useT } from "@/lib/i18n";
import { useSessions } from "@/lib/pi/sessions";
import { requestRemoteSessions } from "@/lib/pi/remote-session-history";
import type { RemoteProjectSummary } from "@/lib/backend/ports/remote-profiles";

/**
 * TopBar project switcher — replaces the static subtitle line.
 * Shows the current project name; the dropdown lists recent projects and
 * a native "open folder" picker. Hidden behaviors live in the workspace
 * store (openProject stops pi, resets the tree, restarts pi in the new root).
 */
export function ProjectSwitcher() {
  const {
    root,
    mock,
    recents,
    switching,
    targetId,
    pickProject,
    openProject,
    openRemoteProject,
    removeRecent,
  } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [remoteProjects, setRemoteProjects] = useState<{
    targetId: string;
    profileRevision: number;
    serverId: string;
    projects: RemoteProjectSummary[];
  } | null>(null);
  const binding = useSessions((state) => state.executionBinding);
  const remoteServerId = useSessions((state) => state.remoteServerId);
  const profileId = binding.kind === "ssh" ? binding.profileId : null;
  const profileRevision = binding.kind === "ssh" ? binding.profileRevision : null;
  useEffect(() => {
    if (!open || profileId === null || profileRevision === null) return;
    let active = true;
    void requestRemoteSessions({ profileId, profileRevision }, {
      operation: "projects",
      expectedServerId: remoteServerId ?? undefined,
    })?.then((snapshot) => {
      if (active) setRemoteProjects({
        targetId,
        profileRevision,
        serverId: snapshot.serverId,
        projects: snapshot.projects ?? [],
      });
    }).catch(() => {
      if (active) setRemoteProjects(null);
    });
    return () => { active = false; };
  }, [open, profileId, profileRevision, remoteServerId, targetId]);
  const [browsing, setBrowsing] = useState(false);
  const t = useT();

  // Scoped to the machine currently selected on the right. A remote path is only
  // meaningful paired with its host, so showing another host's projects here would
  // offer directories this target cannot open.
  const remote = targetId !== LOCAL_WORKSPACE_TARGET;
  const serverRecents = remoteProjects?.targetId === targetId &&
    remoteProjects.profileRevision === profileRevision &&
    (!remoteServerId || remoteProjects.serverId === remoteServerId) ? remoteProjects.projects : [];
  const busyByPath = new Map(serverRecents.map(({ cwd, busyTaskCount }) => [cwd, busyTaskCount ?? 0]));
  const syncedPaths = new Set(serverRecents.map((project) => project.cwd));
  const visibleRecents = [
    ...serverRecents.map(({ cwd, updatedAt }) => ({
      path: cwd,
      name: projectName(cwd),
      targetId,
      lastOpenedAt: updatedAt,
    })),
    ...recents.filter((recent) => recent.targetId === targetId && !syncedPaths.has(recent.path)),
  ].sort((a, b) => Number((busyByPath.get(b.path) ?? 0) > 0) - Number((busyByPath.get(a.path) ?? 0) > 0)
    || b.lastOpenedAt - a.lastOpenedAt);
  const openRecent = (path: string) => (remote ? openRemoteProject(path) : openProject(path));

  // Backend kind is configured client-side, so prerendered HTML cannot know it.
  // Render nothing until hydrated — matches the server output in both modes.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;

  // browser preview has no real projects — keep the original static subtitle.
  // The branch half of it now comes from `GitBranchLabel`, which serves preview a
  // canned `main`, so that the label people review is the one that ships.
  if (mock) {
    return (
      <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
        pi-desktop
      </span>
    );
  }

  const name = root ? projectName(root) : t("project.none");

  return (
    <div style={{ position: "relative" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        title={root ?? undefined}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: 0,
          border: "none",
          background: "transparent",
          fontSize: 11,
          color: switching ? "var(--accent)" : "var(--text-tertiary)",
          cursor: "pointer",
          fontFamily: "var(--font-ui)",
        }}
      >
        <span
          style={{
            maxWidth: 180,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {switching ? t("project.switching") : name}
        </span>
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ type: "spring", stiffness: 500, damping: 30 }}
          style={{ display: "grid", placeItems: "center" }}
        >
          <ChevronDown size={11} />
        </motion.span>
      </button>

      <AnimatePresence>
        {open && (
          <>
            {/* click-away layer */}
            <div
              onClick={() => {
                setOpen(false);
                setBrowsing(false);
              }}
              style={{ position: "fixed", inset: 0, zIndex: 60 }}
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: -6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: -6 }}
              transition={{ type: "spring", stiffness: 450, damping: 32 }}
              className="material"
              style={{
                position: "absolute",
                top: "calc(100% + 10px)",
                left: -8,
                width: 300,
                maxHeight: "min(65vh, 440px)",
                overflowY: "auto",
                zIndex: 61,
                padding: 6,
                borderRadius: "var(--radius-lg)",
                border: "1px solid var(--separator)",
                boxShadow: "var(--shadow-lg)",
                transformOrigin: "top left",
              }}
            >
              <div
                style={{
                  padding: "6px 10px 4px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  letterSpacing: 0.4,
                  textTransform: "uppercase",
                  color: "var(--text-tertiary)",
                }}
              >
                {t("project.recent")}
              </div>

              {visibleRecents.length === 0 && (
                <div
                  style={{
                    padding: "6px 10px 8px",
                    fontSize: 12,
                    color: "var(--text-tertiary)",
                  }}
                >
                  {remote ? t("project.noRecentsRemote") : t("project.noRecents")}
                </div>
              )}

              {visibleRecents.map((r) => {
                const current = r.path === root;
                const busyCount = busyByPath.get(r.path) ?? 0;
                return (
                  <div
                    key={r.path}
                    className="pi-row"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      borderRadius: 8,
                      background: current ? "var(--accent-muted)" : "transparent",
                    }}
                  >
                    <button
                      onClick={() => {
                        setOpen(false);
                        if (!current) void openRecent(r.path);
                      }}
                      title={r.path}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "7px 4px 7px 10px",
                        border: "none",
                        background: "transparent",
                        cursor: "pointer",
                        textAlign: "left",
                        fontFamily: "var(--font-ui)",
                      }}
                    >
                      <span
                        style={{
                          color: "var(--accent)",
                          display: "grid",
                          placeItems: "center",
                          flexShrink: 0,
                        }}
                      >
                        <Folder size={14} />
                      </span>
                      <span style={{ minWidth: 0 }}>
                        <span
                          style={{
                            display: "block",
                            fontSize: 12.5,
                            color: "var(--text-primary)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {r.name}
                        </span>
                        {busyCount > 0 && (
                          <span style={{ display: "block", fontSize: 10.5, color: "var(--accent)" }}>
                            {t("project.remoteBusy", { count: String(busyCount) })}
                          </span>
                        )}
                        <span
                          style={{
                            display: "block",
                            fontSize: 10.5,
                            color: "var(--text-tertiary)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {r.path}
                        </span>
                      </span>
                    </button>
                    {current ? (
                      <span
                        style={{
                          color: "var(--accent)",
                          padding: "0 10px",
                          display: "grid",
                          placeItems: "center",
                        }}
                      >
                        <Check size={13} />
                      </span>
                    ) : !syncedPaths.has(r.path) && (
                      <button
                        onClick={() => void removeRecent(r.path, r.targetId)}
                        title={t("project.remove")}
                        style={{
                          border: "none",
                          background: "transparent",
                          color: "var(--text-tertiary)",
                          padding: "0 10px",
                          cursor: "pointer",
                          display: "grid",
                          placeItems: "center",
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                );
              })}

              <div
                style={{
                  height: 1,
                  background: "var(--separator)",
                  margin: "6px 4px",
                }}
              />

              {/* Branches on the machine, because the two cases have nothing in
                  common: locally the native dialog is strictly better (it knows
                  shortcuts, drives, and the user's muscle memory), and remotely there
                  is no dialog at all — only a listing the app draws itself. */}
              {browsing ? (
                <div style={{ padding: "6px 8px 4px" }}>
                  <RemoteFolderPicker
                    targetId={targetId}
                    hostLabel={targetId.replace(/^ssh:/, "")}
                    onCancel={() => setBrowsing(false)}
                    onChoose={(path) => {
                      setBrowsing(false);
                      setOpen(false);
                      void openRemoteProject(path);
                    }}
                  />
                </div>
              ) : (
                <button
                  className="pi-row"
                  onClick={() => {
                    if (remote) {
                      setBrowsing(true);
                      return;
                    }
                    setOpen(false);
                    void pickProject();
                  }}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    width: "100%",
                    padding: "8px 10px",
                    border: "none",
                    borderRadius: 8,
                    background: "transparent",
                    cursor: "pointer",
                    fontSize: 12.5,
                    color: "var(--text-primary)",
                    textAlign: "left",
                    fontFamily: "var(--font-ui)",
                  }}
                >
                  <span style={{ color: "var(--accent)", display: "grid", placeItems: "center" }}>
                    {remote ? <Server size={14} /> : <FolderOpen size={14} />}
                  </span>
                  {remote ? t("project.openRemote") : t("project.open")}
                </button>
              )}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}

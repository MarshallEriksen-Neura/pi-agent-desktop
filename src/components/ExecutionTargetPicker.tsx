"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@appica/ui-react/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@appica/ui-react/dropdown-menu";
import { AlertTriangle, Check, ChevronDown, HardDrive, LoaderCircle, Server, Upload } from "lucide-react";
import { RemoteUploadDialog, type RemoteUploadTarget } from "./RemoteUploadDialog";
import { getPort } from "@/lib/backend/composition/container";
import type { ExecutionBinding, RemotePiProfile } from "@/lib/backend/ports/execution-target";
import { t } from "@/lib/i18n";
import { useExtUi } from "@/lib/pi/ext-ui";
import { useSessions } from "@/lib/pi/sessions";
import { chooseRemoteWorkspace, requestRemoteSessions } from "@/lib/pi/remote-session-history";
import { usePi } from "@/lib/pi/store";
import { rememberRemoteHome } from "@/lib/remote-home-cache";
import { useWorkspace, type RecentProject } from "@/lib/workspace";
import type { WorkspaceTargetId } from "@/lib/workspace-target";

const LOCAL_BINDING: ExecutionBinding = { kind: "local", targetId: "local" };

/**
 * The most recent project on one machine.
 *
 * Switching hosts should land where that host was left, not on whatever directory the
 * profile happens to name — the recents list is already ordered most-recent-first, so
 * the first match is the answer.
 */
function lastProjectFor(
  targetId: WorkspaceTargetId,
  recents: RecentProject[],
): string | undefined {
  return recents.find((recent) => recent.targetId === targetId)?.path;
}

export function ExecutionTargetPicker() {
  const profilesPort = getPort("remoteProfiles");
  const [profiles, setProfiles] = useState<RemotePiProfile[]>([]);
  const [upload, setUpload] = useState<RemoteUploadTarget | null>(null);
  const [switching, setSwitching] = useState(false);
  const binding = useSessions((state) => state.executionBinding);
  const switchTarget = useSessions((state) => state.switchExecutionTarget);
  const workspaceRoot = useWorkspace((state) => state.root) ?? "";
  const recents = useWorkspace((state) => state.recents);
  const status = usePi((state) => state.status);

  const reload = useCallback(async () => {
    setProfiles(await profilesPort.list());
    setProfilesLoaded(true);
  }, [profilesPort]);

  useEffect(() => {
    void reload().catch(() => undefined);
  }, [reload]);

  // The profile the current binding points at. Absent once the profile is
  // deleted out from under a live conversation, which the row reports rather
  // than silently falling back to a stale label.
  const currentProfile =
    binding.kind === "ssh"
      ? profiles.find((profile) => profile.id === binding.profileId)
      : undefined;

  // Until the first list() resolves, "deleted" and "not loaded yet" look the
  // same, and warning on the latter puts a triangle on every cold start.
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const profileMissing =
    binding.kind === "ssh" && profilesLoaded && currentProfile === undefined;
  const revisionMismatch = binding.kind === "ssh"
    && currentProfile !== undefined
    && currentProfile.revision !== binding.profileRevision;
  const label = binding.kind === "ssh"
    ? currentProfile?.name ?? binding.hostAlias
    : t("remoteAgent.target.local");
  const unknown = binding.kind === "ssh" && status === "disconnected";
  const needsAttention = unknown || profileMissing || revisionMismatch;
  const targetTitle = profileMissing
    ? t("remoteAgent.target.profileMissing")
    : revisionMismatch
      ? t("remoteAgent.target.profileChanged")
      : unknown
        ? t("remoteAgent.target.statusUnknown")
        : t("remoteAgent.target.select");

  const selectLocal = async () => {
    if (binding.kind === "local" || switching) return;
    setSwitching(true);
    try {
      await switchTarget(LOCAL_BINDING, workspaceRoot);
    } catch (error) {
      useExtUi.getState().pushToast(String(error), "error", 7000);
    } finally {
      setSwitching(false);
    }
  };

  const selectRemote = async (profile: RemotePiProfile) => {
    if (switching) return;
    setSwitching(true);
    useExtUi.getState().pushToast(t("remoteAgent.target.connecting"), "info", 2500);
    try {
      const preflight = await profilesPort.preflight(profile.id);
      if (!preflight.ok) {
        // Report the first failed row: it is the one that caused the cascade,
        // and its fix is spelled out on the settings page.
        const failed = preflight.checks.find((check) => check.status === "failed");
        throw new Error(
          failed
            ? `${t(`settings.remoteAgent.check.${failed.id}`)} — ${failed.error ?? failed.errorCode ?? ""}`.trim()
            : t("remoteAgent.target.notReady", { host: preflight.host }),
        );
      }
      // Kept so the folder browser opens somewhere useful. `$HOME` cannot be expanded
      // locally and the launcher only takes absolute paths, so without this the first
      // browse would start at `/`.
      rememberRemoteHome(profile.id, preflight.home);
      // Opportunistic housekeeping, deliberately not on a timer: acceptance showed
      // orphans need a real network partition, so this is a cold path and a resident
      // reaper would be machinery for an event that almost never fires. Switching to a
      // host is the natural moment — it is the point where stale task directories from a
      // previous session are most likely and least in the way.
      //
      // Fire-and-forget: housekeeping must never be what stops a user connecting.
      if (profile.lifecycle === "detached") {
        void profilesPort.reapTasks(profile.id).catch(() => undefined);
      }
      // The workspace comes from the last project used on this host, not from the
      // profile — one machine holds many projects. With none, the target switches with
      // no project and the project picker asks for one.
      const previous = lastProjectFor(`ssh:${profile.id}`, recents);
      const profileBinding = { profileId: profile.id, profileRevision: profile.revision };
      await profilesPort.autoUpgradeLauncher(profile.id).catch(() => undefined);
      const snapshot = await requestRemoteSessions(profileBinding, { operation: "projects" })?.catch(() => undefined);
      const currentProject = binding.kind === "ssh" && binding.profileId === profile.id
        ? binding.remoteCwd
        : undefined;
      const cwd = chooseRemoteWorkspace(
        snapshot?.projects,
        currentProject,
        previous,
        profile.remoteCwd ?? preflight.home ?? "/",
      );
      await switchTarget({
        kind: "ssh",
        profileId: profile.id,
        profileRevision: profile.revision,
        hostAlias: profile.sshHost,
        remoteCwd: cwd,
        ...(snapshot ? { expectedServerId: snapshot.serverId } : {}),
        launcherProtocolVersion: profile.launcherProtocolVersion,
      }, workspaceRoot);
      await useWorkspace.getState().openRemoteProject(cwd);
    } catch (error) {
      useExtUi.getState().pushToast(
        t("remoteAgent.target.unavailable", { error: error instanceof Error ? error.message : String(error) }),
        "error",
        8000,
      );
    } finally {
      setSwitching(false);
    }
  };

  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("remoteAgent.target.select")}
            title={targetTitle}
            disabled={switching}
            style={{
              minWidth: 0,
              maxWidth: 148,
              height: 30,
              paddingInline: 8,
              color: needsAttention ? "var(--warning)" : binding.kind === "ssh" ? "var(--accent)" : "var(--text-secondary)",
            }}
          />
        )}
      >
        {switching ? (
          <LoaderCircle size={14} className="animate-spin" />
        ) : profileMissing || revisionMismatch ? (
          <AlertTriangle size={14} />
        ) : binding.kind === "ssh" ? (
          <Server size={14} />
        ) : (
          <HardDrive size={14} />
        )}
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        <ChevronDown size={12} style={{ flexShrink: 0, opacity: 0.65 }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" style={{ minWidth: 220 }}>
        <DropdownMenuGroup>
          <DropdownMenuGroupLabel>{t("remoteAgent.target.select")}</DropdownMenuGroupLabel>
          <DropdownMenuItem onClick={() => void selectLocal()}>
            <HardDrive size={14} />
            <span style={{ flex: 1 }}>{t("remoteAgent.target.local")}</span>
            {binding.kind === "local" && <Check size={14} />}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {profiles.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuGroupLabel>{t("settings.remoteAgent.profiles")}</DropdownMenuGroupLabel>
              {profiles.map((profile) => {
                const active = binding.kind === "ssh"
                  && binding.profileId === profile.id
                  && binding.profileRevision === profile.revision;
                return (
                  <DropdownMenuItem key={profile.id} onClick={() => void selectRemote(profile)}>
                    <Server size={14} />
                    <span style={{ display: "grid", flex: 1, minWidth: 0 }}>
                      <span>{profile.name}</span>
                      {/* The host, and only the host. This picker answers "which
                          machine"; the project picker answers "which directory on it".
                          Showing a path here made one config out of two independent
                          choices, and made it look as though a profile owned exactly
                          one project. */}
                      <span
                        style={{
                          color: "var(--text-tertiary)",
                          fontSize: 11,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {profile.sshHost}
                      </span>
                    </span>
                    {active && <Check size={14} />}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuGroup>
          </>
        )}
        {binding.kind === "ssh" && currentProfile && !revisionMismatch && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => setUpload({
                profile: currentProfile,
                initialPath: binding.remoteCwd,
                expectedServerId: binding.expectedServerId,
              })}
            >
              <Upload size={14} />
              {t("remoteAgent.upload.title")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <>
      {menu}
      {upload && <RemoteUploadDialog {...upload} onClose={() => setUpload(null)} />}
    </>
  );
}

"use client";

/**
 * Plugins — one page for the whole package lifecycle.
 *
 * This used to be two nav entries. `/plugins/` listed what was installed and
 * `/store/` browsed npm for more, but they wrote the same `packages[]` array
 * through the same `pi install`, kept their own copy of the same scope selector,
 * and the store could not even render its own rows without reading the installed
 * list to decide which ones to badge. They were one feature split across two
 * screens, so they are one screen now: Installed maintains, Discover adds.
 */

import { useEffect } from "react";
import { motion } from "motion/react";
import { Button } from "@appica/ui-react/button";
import styles from "@/components/plugins/plugins.module.css";
import { RefreshCw, RotateCcw } from "lucide-react";
import { usePi } from "@/lib/pi/store";
import { usePiSettings } from "@/lib/pi/settings";
import { useSessions } from "@/lib/pi/sessions";
import { usePackageManager } from "@/lib/pi/package-manager";
import { usePiManagement } from "@/lib/pi/management";
import { useWorkspace } from "@/lib/workspace";
import { piManagementTargetKey } from "@/lib/backend/ports/pi-management";
import { useT } from "@/lib/i18n";
import { Skeleton } from "@appica/ui-react/skeleton";
import { GroupRow, InsetGroup, SettingsPage, Segmented } from "@/components/settings-ui";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { InstalledPanel } from "@/components/plugins/InstalledPanel";
import { DiscoverPanel } from "@/components/plugins/DiscoverPanel";
import { StatusBanner } from "@/components/plugins/StatusBanner";

type Mode = "installed" | "discover";

export default function PluginsPage() {
  const { commands, mock, refresh } = usePi();
  const settings = usePiSettings();
  const pm = usePackageManager();
  const t = useT();
  const binding = useSessions((state) => state.executionBinding);
  const remote = binding.kind === "ssh";
  const root = useWorkspace((state) => state.root);
  const management = usePiManagement();
  const ready = management.loaded && management.targetKey === piManagementTargetKey(binding, root);
  const { view, changeView } = pm;
  const mode = view.mode ?? "installed";
  const setMode = (mode: Mode) => changeView({ mode });

  useEffect(() => {
    if (!remote) void settings.load();
    const management = usePiManagement.getState();
    // Reuse a settled snapshot for the same host/project; a real target change
    // still reloads. The management store coalesces concurrent callers, including
    // Strict Mode's initial effect replay.
    if (management.loaded && management.targetKey === management.context().targetKey) return;
    void management.load();
  }, [binding, remote, root]);

  /**
   * Nothing installed yet? Open on Discover instead. An empty maintenance list
   * is not a screen anyone came here for, and the only useful thing to do from
   * it is exactly what the other half does. Decided once, after settings land,
   * so it can never yank the panel out from under someone mid-session.
   */
  useEffect(() => {
    if (ready && !view.mode) changeView({ mode: pm.hasPackages ? "installed" : "discover" });
  }, [ready, view.mode, changeView, pm.hasPackages]);

  const canReadRemote = management.availability?.capabilities.includes("pi-packages-read-v1") ?? false;
  const canMutate = !remote ||
    (management.availability?.capabilities.includes("pi-packages-mutate-v1") ?? false);
  if (!ready) {
    return (
      <SettingsPage title={t("plugins.title")} maxWidth={800}>
        <StatusBanner status={pm.status} progress={pm.progress} onDismiss={pm.clearStatus} />
        <div role="status" aria-label={t("common.loading")} aria-busy="true">
          <Skeleton
            style={{ width: "42%", height: 13, borderRadius: 7, margin: "0 0 20px" }}
          />
          <Skeleton style={{ width: "100%", height: 32, borderRadius: 9 }} />
          <InsetGroup
            header={<Skeleton style={{ width: 92, height: 12, borderRadius: 6 }} />}
            footer={<Skeleton style={{ width: "68%", height: 12, borderRadius: 6 }} />}
          >
            {[0, 1, 2].map((i) => (
              <GroupRow
                key={i}
                first={i === 0}
                title={<Skeleton style={{ width: `${44 - i * 4}%`, height: 14 }} />}
                detail={<Skeleton style={{ width: `${72 - i * 5}%`, height: 12 }} />}
                trailing={<Skeleton style={{ width: 54, height: 28, borderRadius: 8 }} />}
              />
            ))}
          </InsetGroup>
        </div>
      </SettingsPage>
    );
  }

  if (remote && !canReadRemote) {
    return (
      <SettingsPage
        title={t("plugins.title")}
        subtitle={t("remoteManagement.unavailableSubtitle")}
        maxWidth={800}
      >
        <StatusBanner status={pm.status} progress={pm.progress} onDismiss={pm.clearStatus} />
        <StatusBanner
          status={{
            ok: false,
            text: management.error ?? t("remoteManagement.unavailableDetail"),
          }}
        />
      </SettingsPage>
    );
  }

  const extCommandCount = commands.filter((c) => c.source?.startsWith("extension:")).length;

  return (
    <SettingsPage
      title={t("plugins.title")}
      maxWidth={800}
      subtitle={
        mock
          ? t("plugins.subtitleMock")
          : t("plugins.subtitleCount", {
              pkgs: pm.packages.length,
              cmds: extCommandCount,
            })
      }
    >
      <div className={styles.toolbar}>
        <div className={styles.tabs}>
          <Segmented
            options={["installed", "discover"] as const}
            value={mode}
            onChange={setMode}
            labelOf={(option) => t(`plugins.mode.${option}`)}
          />
        </div>
        <motion.button
          whileTap={{ scale: 0.9 }}
          transition={{ type: "spring", stiffness: 500, damping: 24 }}
          onClick={() => {
            if (!remote) void settings.load();
            void usePiManagement.getState().load();
            refresh();
          }}
          disabled={pm.busy}
          aria-label={t("plugins.refreshDetail")}
          title={t("plugins.refreshDetail")}
          className={styles.iconButton}
        >
          <RefreshCw size={15} className={management.loading ? "motion-safe:animate-spin" : undefined} />
        </motion.button>
        {mode === "installed" && pm.hasPackages && (
          <Button
            variant="primary"
            size="sm"
            disabled={pm.busy || !canMutate}
            onClick={() => void pm.updateAll()}
            style={{ borderRadius: 9, height: 34, background: "var(--accent)", color: "var(--text-on-accent)" }}
          >
            <RotateCcw size={14} aria-hidden className={pm.updatingAll ? "motion-safe:animate-spin" : undefined} />
            {pm.updatingAll ? t("plugins.updating") : t("plugins.updateAll")}
          </Button>
        )}
      </div>

      <StatusBanner status={pm.status} progress={pm.progress} onDismiss={pm.clearStatus} />
      {remote && !canMutate && (
        <StatusBanner status={{ ok: false, text: t("remoteManagement.mutationUnavailable") }} />
      )}

      {mode === "installed" ? (
        <InstalledPanel
          pm={pm}
          onBrowse={() => setMode("discover")}
          canMutate={canMutate}
          remote={remote}
        />
      ) : (
        <DiscoverPanel pm={pm} canMutate={canMutate} />
      )}

      <ConfirmDialog
        open={pm.pendingUpdate !== null}
        title={t("plugins.updateDuplicateTitle")}
        message={t("plugins.updateDuplicateConfirm")}
        detail={pm.pendingUpdate?.source}
        confirmLabel={t("plugins.updateBoth")}
        danger={false}
        icon={<RotateCcw size={22} color="var(--accent)" />}
        onConfirm={pm.confirmPendingUpdate}
        onCancel={pm.cancelPendingUpdate}
      />

      {!remote && settings.lastError && (
        <p style={{ marginTop: 16, fontSize: 12.5, color: "var(--danger)" }}>
          {settings.lastError}
        </p>
      )}
    </SettingsPage>
  );
}

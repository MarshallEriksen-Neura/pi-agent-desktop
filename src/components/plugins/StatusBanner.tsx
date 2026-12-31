"use client";

/**
 * The one status line for every package mutation on the page.
 *
 * Both halves reported outcomes before the merge, in two different shapes: the
 * plugins page used a bordered banner with a state icon, the store page used a
 * bare line of coloured text. This is the former, hoisted into the shell, so an
 * install reads the same whichever half you started it from.
 *
 * It deliberately does *not* offer a restart. Every mutation here sets
 * `dirtyRestart`, which raises the global RestartPiToast — that toast owns the
 * restart button, and repeating the instruction here would be advice with no
 * affordance attached to it.
 */

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { CircleCheck, CircleX, RefreshCw, X } from "lucide-react";
import { packageProgressLabel, type PackageProgress } from "@/lib/pi/package-activity";
import { useT } from "@/lib/i18n";
import styles from "./plugins.module.css";

function ElapsedTime({ startedAt }: { startedAt: number }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const time = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
  return <span className={styles.elapsed}>{t("plugins.progress.elapsed", { time })}</span>;
}

export function StatusBanner({
  status,
  progress,
  onDismiss,
}: {
  status: { ok: boolean; text: string } | null;
  progress?: PackageProgress;
  onDismiss?: () => void;
}) {
  const reduce = useReducedMotion();
  const t = useT();
  const tint = status?.ok ? "var(--success)" : "var(--danger)";
  if (progress) {
    const label = packageProgressLabel(t, progress);
    return (
      <div className={styles.progress}>
        <RefreshCw size={17} aria-hidden className="motion-safe:animate-spin" />
        <div role="status" style={{ minWidth: 0 }}>
          <strong>{label}</strong>
          <div>{t("plugins.progress.background")}</div>
        </div>
        <ElapsedTime startedAt={progress.startedAt} />
        <div className={styles.track} role="progressbar" aria-label={label} />
      </div>
    );
  }
  return (
    <AnimatePresence initial={false}>
      {status && (
        <motion.div
          role={status.ok ? "status" : "alert"}
          initial={reduce ? { opacity: 0 } : { opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduce ? { opacity: 0 } : { opacity: 0, y: -6 }}
          transition={{ type: "spring", stiffness: 420, damping: 32 }}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            marginTop: 16,
            padding: "10px 14px",
            fontSize: 12.5,
            lineHeight: 1.5,
            borderRadius: "var(--radius-md)",
            border: `1px solid color-mix(in srgb, ${tint} 35%, transparent)`,
            background: `color-mix(in srgb, ${tint} 8%, transparent)`,
            color: "var(--text-primary)",
          }}
        >
          {status.ok ? (
            <CircleCheck size={15} aria-hidden style={{ flexShrink: 0, color: tint }} />
          ) : (
            <CircleX size={15} aria-hidden style={{ flexShrink: 0, color: tint }} />
          )}
          <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{status.text}</span>
          {onDismiss && (
            <button className={styles.iconButton} aria-label={t("common.close")} onClick={onDismiss}>
              <X size={15} />
            </button>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

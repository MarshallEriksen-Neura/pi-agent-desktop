"use client";

import { useEffect, useState } from "react";
import { CircleCheck, CircleMinus, CircleAlert, RotateCcw, Square, X } from "lucide-react";
import { useT } from "@/lib/i18n";
import type { CompactionNotice, RetryState } from "@/lib/pi/chat";
import styles from "./CompactionBanner.module.css";

interface Props {
  notice: CompactionNotice;
  retry?: RetryState;
  stopping: boolean;
  onStop?: () => void;
  onRetry?: () => void;
  onDismiss: () => void;
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const time = [Math.floor(seconds / 60), seconds % 60].map((v) => String(v).padStart(2, "0")).join(":");
  return <span role="timer" className={styles.time} aria-label={t("compaction.elapsed", { time })}>{time}</span>;
}

/** An indeterminate stack folding inward. Pi reports no percent complete. */
function Stack() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <path className={styles.top} d="m2 7 10-5 10 5-10 5z" fill="currentColor" fillOpacity=".12" />
      <path d="m2 12 10 5 10-5" />
      <path className={styles.bottom} d="m2 17 10 5 10-5" />
    </svg>
  );
}

export function CompactionBanner({ notice, retry, stopping, onStop, onRetry, onDismiss }: Props) {
  const t = useT();
  const { phase, reason, startedAt, endedAt, tokensBefore, estimatedTokensAfter } = notice;
  const running = phase === "running";
  const failed = phase === "failed";

  useEffect(() => {
    if (running || failed || endedAt === undefined) return;
    const timer = setTimeout(onDismiss, Math.max(0, endedAt + 6000 - Date.now()));
    return () => clearTimeout(timer);
  }, [running, failed, endedAt, onDismiss]);

  const title = running
    ? t(stopping ? "compaction.stopping" : reason === "manual" ? "compaction.manual"
      : reason === "overflow" ? "compaction.overflow" : "compaction.automatic")
    : t(failed ? "compaction.failure" : phase === "success" ? "compaction.complete" : "compaction.aborted");
  let detail = failed ? notice.error : undefined;
  if (phase === "success" && tokensBefore !== undefined && estimatedTokensAfter !== undefined) {
    detail = t("compaction.tokens", {
      before: tokensBefore.toLocaleString(), after: estimatedTokensAfter.toLocaleString(),
    });
  } else if (running && !stopping && retry) {
    detail = t("compaction.retrying", { attempt: retry.attempt, max: retry.maxAttempts });
  }

  return (
    <div className={styles.banner} data-phase={phase} data-testid="compaction-banner">
      <div className={styles.icon} aria-hidden="true">
        {running ? <Stack /> : failed ? <CircleAlert size={18} />
          : phase === "success" ? <CircleCheck size={18} /> : <CircleMinus size={18} />}
      </div>
      <div role={failed ? "alert" : "status"} className={styles.copy}>
        <strong>{title}</strong>
        {detail && <span title={detail} dir="auto">{detail}</span>}
      </div>
      {running && <Elapsed key={startedAt} startedAt={startedAt} />}
      {running && onStop && (
        <button type="button" className={styles.action} disabled={stopping} onClick={onStop}>
          <Square size={11} fill="currentColor" aria-hidden="true" />{t("agent.stop")}
        </button>
      )}
      {failed && onRetry && (
        <button type="button" className={styles.action} onClick={onRetry} aria-label={t("compaction.retry")}>
          <RotateCcw size={13} aria-hidden="true" />{t("agent.errorRetry")}
        </button>
      )}
      {!running && (
        <button type="button" className={styles.close} onClick={onDismiss} aria-label={t("common.close")}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}

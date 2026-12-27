"use client";

import { useRef } from "react";
import { AlertTriangle, Bell, BellOff, ListX, MessageSquare, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useModalFocus } from "@/hooks/useModalFocus";
import { useI18n, useT } from "@/lib/i18n";
import { useExtUi, type NotificationEntry } from "@/lib/pi/ext-ui";
import { getSessionTitle } from "@/lib/pi/task-context";
import { isMacPlatform } from "@/lib/shortcuts";

export function NotificationBell() {
  const t = useT();
  const open = useExtUi((s) => s.notificationsOpen);
  const count = useExtUi((s) => s.notifications.filter((entry) => entry.unread).length);
  const label = count ? t("inbox.unread", { count }) : t("inbox.title");
  return (
    <button
      type="button" className="inbox-bell" data-testid="notification-bell"
      aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => useExtUi.getState().setNotificationsOpen(true)}
    >
      <Bell size={18} />
      {count > 0 && <span aria-hidden>{count > 99 ? "99+" : count}</span>}
    </button>
  );
}

function NotificationRow({ entry, onRemove }: { entry: NotificationEntry; onRemove: () => void }) {
  const t = useT();
  const locale = useI18n((s) => s.locale);
  const time = new Date(entry.createdAt);
  const source = entry.taskId ? getSessionTitle(entry.taskId) || t("inbox.extension") : t("inbox.desktop");
  const severity = entry.kind === "info" ? null : t(`inbox.${entry.kind}`);
  return (
    <li className="inbox-row" data-kind={entry.kind}>
      <span className="inbox-icon" data-unread={entry.unread} aria-hidden="true">
        {severity ? <AlertTriangle size={15} /> : entry.taskId ? <MessageSquare size={15} /> : <Bell size={15} />}
      </span>
      <div style={{ minWidth: 0 }}>
        <div className="inbox-meta">
          <strong title={source}>{source}</strong>
          {severity && <span className="inbox-severity">{severity}</span>}
          {entry.count > 1 && (
            <span title={t("inbox.repeated", { count: entry.count })}>×{entry.count}</span>
          )}
          <time dateTime={time.toISOString()} title={time.toLocaleString(locale)}>
            {time.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })}
          </time>
        </div>
        <p>{entry.message}</p>
      </div>
      <button type="button" className="inbox-remove" aria-label={t("inbox.remove")} title={t("inbox.remove")}
        onClick={onRemove}>
        <X size={14} />
      </button>
    </li>
  );
}

export function NotificationDrawer() {
  const t = useT();
  const open = useExtUi((s) => s.notificationsOpen);
  const entries = useExtUi((s) => s.notifications);
  const reduced = useReducedMotion();
  const closeButton = useRef<HTMLButtonElement>(null);
  const close = () => useExtUi.getState().setNotificationsOpen(false);
  const ref = useModalFocus<HTMLDivElement>({ open, initialFocusRef: closeButton, onEscape: close });
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="inbox-overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }}
          exit={{ opacity: 0 }} transition={{ duration: reduced ? 0 : 0.16 }}
          onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
          <motion.div ref={ref} className="inbox-panel" role="dialog" aria-modal="true"
            aria-labelledby="inbox-title" tabIndex={-1}
            initial={{ x: reduced ? 0 : "-100%" }} animate={{ x: 0 }} exit={{ x: reduced ? 0 : "-100%" }}
            transition={{ duration: reduced ? 0 : 0.23, ease: [0.22, 0.8, 0.25, 1] }}>
            <header style={isMacPlatform() ? { paddingTop: 40 } : undefined}>
              <h2 id="inbox-title">{t("inbox.title")}</h2>
              {entries.length > 0 && (
                <button type="button" className="inbox-clear" onClick={() => {
                  closeButton.current?.focus();
                  useExtUi.getState().clearNotifications();
                }}>
                  <ListX size={15} />{t("inbox.clear")}
                </button>
              )}
              <button type="button" ref={closeButton} aria-label={t("common.close")} onClick={close}>
                <X size={18} />
              </button>
            </header>
            {entries.length ? (
              <div className="inbox-feed" aria-live="polite">
                {[true, false].map((unread) => {
                  const rows = entries.filter((item) => item.unread === unread);
                  return rows.length > 0 && (
                    <section key={String(unread)}>
                      <h3>{t(unread ? "inbox.new" : "inbox.earlier")} <span>{rows.length}</span></h3>
                      <ul>
                        {rows.map((entry) => (
                          <NotificationRow key={entry.id} entry={entry} onRemove={() => {
                            closeButton.current?.focus();
                            useExtUi.getState().removeNotification(entry.id);
                          }} />
                        ))}
                      </ul>
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className="inbox-empty">
                <BellOff size={28} strokeWidth={1.5} />
                <strong>{t("inbox.empty")}</strong>
                <p>{t("inbox.emptyHint")}</p>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

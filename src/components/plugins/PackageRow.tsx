"use client";

/**
 * The package row shared by both halves of the plugins page.
 *
 * Installed and Discover render the *same* row so a package does not change
 * appearance when it crosses from one to the other: same sigil, same name
 * treatment, same meta line. Only the trailing control differs — Install on one
 * side, Update plus an overflow menu on the other.
 */

import { useT } from "@/lib/i18n";
import styles from "./plugins.module.css";
import { packageSigil } from "@/lib/pi/package-origin";
import type { PackageSourceKind } from "@/lib/pi/package-update";

export function PackageRow({
  first,
  kind,
  name,
  meta,
  description,
  trailing,
  active,
  outdated,
}: {
  first?: boolean;
  kind: PackageSourceKind;
  name: string;
  /** short facts under the name — origin, scope, pinned ref */
  meta: string;
  /** registry blurb; clamped to two lines so long ones can't stretch the row */
  description?: string;
  trailing?: React.ReactNode;
  active?: boolean;
  outdated?: boolean;
}) {
  const t = useT();
  const { tint, Icon } = packageSigil(kind);
  return (
    <article className={styles.row} aria-busy={active} style={{ borderTop: first ? "none" : undefined }}>
      <span className={styles.sigil} style={{ color: tint }}><Icon size={19} aria-hidden /></span>
      <div className={styles.info}>
        <h3>{name}</h3>
        <div className={styles.meta}>
          <span>{t(`plugins.origin.${kind}`)}</span>
          <span style={{ color: outdated ? "var(--accent)" : undefined }}>{meta}</span>
        </div>
        {description && <p>{description}</p>}
      </div>
      {trailing}
    </article>
  );
}

import type { ReactNode } from "react";

import { GeneralMana, Spinner } from "@dcl/one-ui";

import styles from "./ManaNotice.module.css";

/** The `processing` notice's words (Figma 3846:35391): the order is on its way. */
export const MANA_ON_ITS_WAY = { lead: "Your MANA is on its way.", rest: "We'll notify you once it's available." } as const;

/**
 * Figma `mana-notice` (Design System | Web 3742:474): a MANA line above a page's results, with one action. `default`
 * shows the MANA mark; `processing` shows the spinner while an order is on its way. With `live`, a change of its words
 * is announced: the paragraph stays the same element, so only the words change inside a region already present.
 * `children` sit after the action, outside what changes between the states (the notice's dialog).
 */
export function ManaNotice({
  processing,
  lead,
  rest,
  action,
  live = false,
  className,
  children,
}: {
  processing: boolean;
  lead: string;
  rest: string;
  action: ReactNode;
  live?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={[styles.root, className].filter(Boolean).join(" ")} role="note">
      <span className={styles.chip} aria-hidden="true">
        {processing ? <Spinner variant="light" size={16} /> : <GeneralMana size={16} />}
      </span>
      <p className={styles.text} aria-live={live ? "polite" : undefined}>
        <strong>{lead}</strong> {rest}
      </p>
      {action}
      {children}
    </div>
  );
}

/** The class the notice's action takes: its width on a phone. */
export const manaNoticeActionClass = styles.action;

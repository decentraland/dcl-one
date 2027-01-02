import React, { useEffect, useState } from 'react';
import { TbX } from 'react-icons/tb';

import { t } from '../../../lib/i18n';
import { Hint } from './Hint';

import styles from './Overlay.module.css';

/** One picture button of a tool's strip, its name and purpose in a hint beside it. */
export const StripButton: React.FC<
  Pick<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'aria-pressed' | 'aria-expanded' | 'disabled' | 'onClick' | 'children'
  > & { hint: string; label: string }
> = ({ hint, label, children, ...button }) => (
  <Hint
    label={hint}
    side="right"
  >
    <button
      type="button"
      className={styles.toolButton}
      aria-label={label}
      {...button}
    >
      {children}
    </button>
  </Hint>
);

/** A budget as a small ring and its percentage; near the limit it says the numbers. */
export const BudgetGauge: React.FC<{
  hint: string;
  level: 'ok' | 'near' | 'over';
  share: number;
  used: number;
  limit: number;
  what: string;
  open: boolean;
  onToggle(): void;
}> = ({ hint, level, share, used, limit, what, open, onToggle }) => {
  const pct = Math.min(100, Math.round(share * 100));
  return (
    <Hint label={hint}>
      <button
        type="button"
        className={styles.gauge}
        data-level={level}
        aria-expanded={open}
        aria-label={t(
          'Scene budget: {used} of {limit} {what}{level, select, over {, over the limit} near {, near the limit} other {}}',
          { used: used.toLocaleString(), limit: limit.toLocaleString(), what, level },
        )}
        onClick={onToggle}
      >
        <span
          className={styles.gaugeRing}
          style={{ ['--pct' as string]: `${pct}%` }}
          aria-hidden="true"
        />
        <span>
          {level === 'ok'
            ? `${pct}%`
            : `${used.toLocaleString()} / ${limit.toLocaleString()} ${what}`}
        </span>
      </button>
    </Hint>
  );
};

/** A note by the toolbar; a passing one goes by itself, an error stays until closed. */
export const Toast: React.FC<{ text: string; error?: boolean }> = ({ text, error }) => {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    if (error) return;
    const timer = setTimeout(() => setShown(false), 8000);
    return () => clearTimeout(timer);
  }, [error]);
  if (!shown) return null;
  return (
    <div
      className={`${styles.toast} ${styles.toastRow}`}
      data-kind={error ? 'error' : undefined}
      role={error ? 'alert' : 'status'}
    >
      <span>{text}</span>
      <button
        type="button"
        className={styles.iconButton}
        aria-label={t('Dismiss')}
        onClick={() => setShown(false)}
      >
        <TbX />
      </button>
    </div>
  );
};

/** How long a save runs before the panel shows it: most finish sooner and would only flash. */
export const SLOW_SAVE_MS = 400;

/** `on`, once it has stayed true for `ms`; false again as soon as it is false. */
export const useLasting = (on: boolean, ms: number) => {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!on) {
      setLasting(false);
      return;
    }
    const timer = setTimeout(() => setLasting(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && lasting;
};

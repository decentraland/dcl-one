import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { cx } from '/@/lib/cx';
import Button from '/@/atoms/Button';
import IconButton from '/@/atoms/IconButton';
import { t } from '/@/modules/store/translation/utils';

import styles from './Alert.module.css';

export type SnackbarSeverity = 'info' | 'success' | 'warning' | 'error';
export type SnackbarTone = 'neutral' | SnackbarSeverity;

const glyph = (path: ReactNode) => (
  <svg
    className={styles.glyph}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    focusable="false"
  >
    {path}
  </svg>
);

const circle = (
  <circle
    cx="12"
    cy="12"
    r="9"
  />
);

// The marks of the design system's toast: info, check-circle, alert (a circle) and warning-error (a triangle).
const GLYPHS: Record<SnackbarSeverity, ReactNode> = {
  info: glyph(
    <>
      {circle}
      <path d="M12 11v5.5M12 7.75v.01" />
    </>,
  ),
  success: glyph(
    <>
      {circle}
      <path d="M8 12.25l2.75 2.75L16 9.5" />
    </>,
  ),
  warning: glyph(
    <>
      {circle}
      <path d="M12 7.5v5.5M12 16.25v.01" />
    </>,
  ),
  error: glyph(
    <>
      <path d="M10.3 4.2 2.8 17.4A2 2 0 0 0 4.5 20.4h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z" />
      <path d="M12 9.5v4.5M12 17v.01" />
    </>,
  ),
};

type Props = Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'role'> & {
  /** The kind of message: picks the mark. */
  severity?: SnackbarSeverity;
  /** Replaces the mark of the severity, such as a spinner for work in progress. */
  icon?: ReactNode;
  /**
   * Colours the border, the fill and the mark. Only for a notice without actions that must stand out;
   * every other notice is neutral and tells its kind by its mark.
   */
  tone?: SnackbarTone;
  title?: ReactNode;
  /** One or two `SnackbarAction` buttons, before the close button. */
  action?: ReactNode;
  /** Shows the close button. */
  onClose?: () => void;
};

/** The surface of every snackbar notice: the design system's toast. */
export function SnackbarAlert({
  severity = 'info',
  icon,
  tone = 'neutral',
  title,
  action,
  onClose,
  className,
  children,
  ...rest
}: Props) {
  const rich = action !== undefined || onClose !== undefined;
  return (
    <div
      {...rest}
      role="alert"
      data-snackbar-alert=""
      data-tone={tone}
      data-rich={rich || undefined}
      className={cx(styles.toast, className)}
    >
      <span
        className={styles.icon}
        aria-hidden="true"
      >
        {icon ?? GLYPHS[severity]}
      </span>
      <div className={styles.message}>
        {title !== undefined ? <div className={styles.title}>{title}</div> : null}
        {children}
      </div>
      {rich ? (
        <div className={styles.actions}>
          {action}
          {onClose ? (
            <IconButton
              aria-label={t('modal.close')}
              title={t('modal.close')}
              className={styles.close}
              onClick={onClose}
            >
              <svg
                viewBox="0 0 14 14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                focusable="false"
                aria-hidden="true"
              >
                <path d="M3.5 3.5l7 7M10.5 3.5l-7 7" />
              </svg>
            </IconButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type ActionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  /** The action the notice asks for. The other one of a pair, such as Cancel, is secondary. */
  primary?: boolean;
};

/** A button of a notice: the design system's 32px secondary (outlined) or primary (ruby) button. */
export function SnackbarAction({ primary = false, className, ...rest }: ActionProps) {
  return (
    <Button
      {...rest}
      variant={primary ? 'primary' : 'ghost'}
      size="sm"
      className={cx(styles.action, className)}
    />
  );
}

import { useId, type MouseEvent, type ReactNode } from 'react';
import { cx } from '/@/lib/cx';
import Dialog, { type DialogCloseReason } from '/@/atoms/Dialog';
import IconButton from '/@/atoms/IconButton';
import { ChevronLeftOutlinedIcon, CloseRoundedIcon } from '/@/atoms/icons-material';

import { t } from '/@/modules/store/translation/utils';

import styles from './Modal.module.css';

export type ModalProps = {
  open: boolean;
  size?: 'tiny' | 'small' | 'medium' | 'large';
  /** Class of the root element, the one that covers the window. */
  className?: string;
  title?: ReactNode;
  subtitle?: string;
  /** Names a dialog that has no `title`. */
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  /** Goes on the dialog element. */
  'data-testid'?: string;
  header?: ReactNode;
  children?: ReactNode;
  /** Buttons under the content; each one takes an equal share of the row. */
  actions?: ReactNode;
  /** Leaves the close button out of the title bar: Escape and a press on the backdrop still call `onClose`. */
  hideClose?: boolean;
  // Method signatures, so a handler that declares the event of a button still fits.
  /** The dialog gives the reason only: `event` is never set. */
  onClose?(event?: MouseEvent<HTMLButtonElement>, reason?: ModalCloseReason): void;
  onBack?(event?: MouseEvent<HTMLButtonElement>): void;
};

/** A press on the close button gives no reason. */
export type ModalCloseReason = 'backdropClick' | 'escapeKeyDown';

const closeReasons: Record<DialogCloseReason, ModalCloseReason | undefined> = {
  backdrop: 'backdropClick',
  escape: 'escapeKeyDown',
  close: undefined,
};

/**
 * The Creator Hub modal of the design system (ch-modal). One that the user can close or go back
 * from has its title in a title bar; one that only its actions leave has it as the first line of the body.
 */
export function Modal({
  open,
  size = 'medium',
  className,
  title,
  subtitle,
  header,
  children,
  actions,
  hideClose = false,
  onClose,
  onBack,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'data-testid': testId,
}: ModalProps) {
  const titleId = useId();
  const subtitleId = useId();
  const showClose = !!onClose && !hideClose;
  const hasTitleBar = !!onClose || !!onBack;

  return (
    <Dialog
      bare
      open={open}
      onClose={onClose ? reason => onClose(undefined, closeReasons[reason]) : undefined}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy ?? (title && !ariaLabel ? titleId : undefined)}
      aria-describedby={ariaDescribedBy ?? (subtitle ? subtitleId : undefined)}
      data-testid={testId}
      className={cx(styles.paper, styles[size])}
      backdropClassName={cx(styles.root, className)}
    >
      {header}
      {hasTitleBar && (
        <header className={styles.titleBar}>
          {onBack && (
            <IconButton
              className={styles.barButton}
              aria-label={t('title.back')}
              onClick={() => onBack()}
            >
              <ChevronLeftOutlinedIcon />
            </IconButton>
          )}
          {title && (
            <h2
              id={titleId}
              className={styles.barTitle}
            >
              {title}
            </h2>
          )}
          {showClose && (
            <IconButton
              className={cx(styles.barButton, styles.close)}
              aria-label={t('modal.close')}
              onClick={() => onClose()}
            >
              <CloseRoundedIcon />
            </IconButton>
          )}
        </header>
      )}
      <div className={styles.body}>
        {title && !hasTitleBar && (
          <h2
            id={titleId}
            className={styles.title}
          >
            {title}
          </h2>
        )}
        {subtitle && (
          <p
            id={subtitleId}
            className={styles.subtitle}
          >
            {subtitle}
          </p>
        )}
        {children}
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
    </Dialog>
  );
}

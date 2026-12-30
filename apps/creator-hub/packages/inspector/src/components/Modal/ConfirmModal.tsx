import type React from 'react';

import { t } from '../../lib/i18n';
import { cx } from '../../lib/utils/cx';
import { Button } from '../Button';
import Modal from './Modal';

type Props = {
  isOpen: boolean;
  title: string;
  /** What confirming does, under the title. */
  children?: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** Confirming deletes something for good: the confirm button is red. */
  destructive?: boolean;
  onConfirm: () => void;
  /** Also runs when the modal is dismissed with Escape or a click outside it. */
  onCancel: () => void;
  className?: string;
  overlayClassName?: string;
};

/**
 * A question with two answers, in the Creator Hub modal pattern without a title bar: the title,
 * a line of explanation and two buttons of the same width, the one that goes back first.
 */
export function ConfirmModal({
  isOpen,
  title,
  children,
  confirmLabel,
  cancelLabel = t('Cancel'),
  destructive = false,
  onConfirm,
  onCancel,
  className,
  overlayClassName,
}: Props) {
  return (
    <Modal
      isOpen={isOpen}
      onRequestClose={onCancel}
      className={cx('Modal--glow', className)}
      overlayClassName={overlayClassName}
    >
      <div className="ModalBody ModalBody--message">
        <h2 className="ModalTitle">{title}</h2>
        {children ? <p className="ModalText">{children}</p> : null}
        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            variant="primary"
            tone={destructive ? 'danger' : undefined}
            size="lg"
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

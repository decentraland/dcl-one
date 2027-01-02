import { useId, type ReactNode } from 'react';

import { DialogButton } from '../../DialogButton';
import { Loader } from '../../Loader';
import { Modal } from '../Modal';

import styles from './DefaultModal.module.css';

type Action = { label: string; onClick: () => void };

type PrimaryAction = Action & { state: 'idle' | 'blocked' | 'busy' };

type Props = {
  open: boolean;
  title: string;
  onClose: () => void;
  body?: ReactNode;
  children?: ReactNode;
  secondary?: Action;
  primary?: PrimaryAction;
  initialFocus?: 'secondary' | 'content';
  corner?: 'close' | 'none';
};

/** DefaultModal's content, for a modal that swaps one step for another while staying open. */
export type ModalStep = Omit<Props, 'open'>;

/** The DS DefaultModal: title, body, optional content and a Secondary + Primary action row. */
export function DefaultModal({
  open,
  title,
  onClose,
  body,
  children,
  secondary,
  primary,
  initialFocus = 'secondary',
  corner = 'close',
}: Props) {
  const bodyId = useId();
  const busy = primary?.state === 'busy';

  return (
    <Modal
      open={open}
      size="tiny"
      title={title}
      hideClose={corner === 'none'}
      onClose={() => onClose()}
      aria-describedby={body ? bodyId : undefined}
      actions={
        (secondary || primary) && (
          <>
            {secondary && (
              <DialogButton
                type="button"
                tone="secondary"
                autoFocus={initialFocus === 'secondary'}
                disabled={busy}
                onClick={secondary.onClick}
              >
                {secondary.label}
              </DialogButton>
            )}
            {primary && (
              <DialogButton
                type="button"
                tone="primary"
                disabled={primary.state !== 'idle'}
                onClick={primary.onClick}
              >
                {busy ? (
                  <Loader
                    size={24}
                    color="inherit"
                  />
                ) : (
                  primary.label
                )}
              </DialogButton>
            )}
          </>
        )
      }
    >
      {(body || children) && (
        <div className={styles.group}>
          {body && (
            <div
              id={bodyId}
              className={styles.body}
            >
              {body}
            </div>
          )}
          {children}
        </div>
      )}
    </Modal>
  );
}

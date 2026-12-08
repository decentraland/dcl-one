import type { RefObject } from 'react'

import { Button } from '../../../components/Button/Button'
import { Modal } from '../../../components/Modal/Modal'

import styles from './LeaveCreditsDialog.module.css'

type LeaveCreditsDialogProps = {
  labels: {
    confirmTitle: string
    confirmDescription: string
    close: string
    cancel: string
    confirm: string
  }
  pending: boolean
  error: string | undefined
  onConfirm: () => void
  onClose: () => void
  /** Where focus goes back to on close; Safari does not focus a clicked button, so it is passed, not read. */
  returnFocusRef: RefObject<HTMLElement | null>
}

export function LeaveCreditsDialog({
  labels,
  pending,
  error,
  onConfirm,
  onClose,
  returnFocusRef
}: LeaveCreditsDialogProps) {
  return (
    <Modal
      title={labels.confirmTitle}
      description={labels.confirmDescription}
      closeLabel={labels.close}
      dismissible={!pending}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      actions={
        <>
          <Button variant="secondary" size="lg" onClick={onClose} disabled={pending}>
            {labels.cancel}
          </Button>
          <Button size="lg" onClick={onConfirm} loading={pending}>
            {labels.confirm}
          </Button>
        </>
      }
    >
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  )
}

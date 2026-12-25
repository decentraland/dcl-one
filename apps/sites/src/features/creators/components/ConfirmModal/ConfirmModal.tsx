import { useEffect, type ReactNode } from 'react'
import { Button } from '@dcl/one-ui'
import { Confetti } from '../Confetti'
import { WarningIcon } from '../Icons'
import { Modal, ModalFooter } from '../Modal'
import { cx } from '@/data/lib/creators/cx'
import { useNotifications } from '@/data/lib/creators/notifications'
import styles from './ConfirmModal.module.css'
import shared from '../../styles/shared.module.css'

type Action = {
  label: string
  onClick: () => void
  testId: string
  /** Not available yet, e.g. while what it acts on is being read; `status` says why. */
  disabled?: boolean
}

type Props = {
  title: string
  description: ReactNode
  /** Illustration shown instead of the warning glyph. */
  art?: { src: string }
  /** Glyph shown instead of the warning one, for confirmations that aren't warnings. */
  icon?: ReactNode
  /** Failure copy of a rejected confirm, shown as an error toast so the dialog keeps its shape. */
  error?: string | null
  /** Extra content under the description, e.g. an error's technical details. */
  children?: ReactNode
  /** A progress line under the description, announced to screen readers (what a disabled confirm waits for). */
  status?: string
  /** While the confirm action is in flight: blocks closing, disables cancel, spins the confirm button. */
  busy?: boolean
  showClose?: boolean
  /** Rains the purchase confetti over the dialog: for a celebration, never a confirmation. */
  celebrate?: boolean
  onClose: () => void
  cancel?: Action
  confirm?: Action
  /** A wider dialog, for an illustrated notice with longer copy. */
  size?: 'default' | 'medium'
  /** Sizes the two actions to their labels' column and pushes them to the edges, instead of filling the row. */
  spreadActions?: boolean
  /** Keeps a lone action full width, for a dialog that hides Cancel only while its request is open. */
  fillActions?: boolean
  testId: string
}

/** Centered dialog with a glyph or illustration, a heading, copy and up to two footer actions. */
export function ConfirmModal({
  title,
  description,
  art,
  icon,
  error,
  children,
  status,
  busy = false,
  showClose = false,
  celebrate = false,
  onClose,
  cancel,
  confirm,
  size = 'default',
  spreadActions = false,
  fillActions = false,
  testId
}: Props) {
  const showToast = useNotifications(state => state.showToast)
  useEffect(() => {
    if (error) showToast(error, { type: 'error' })
  }, [error, showToast])

  return (
    <Modal
      title={title}
      size={size}
      onClose={onClose}
      closeDisabled={busy}
      hideTitle
      showClose={showClose}
      testId={testId}
    >
      {celebrate && <Confetti />}
      <div className={styles.wrap} data-art={art ? 'image' : 'icon'}>
        {art ? (
          <img className={styles.art} src={art.src} alt="" />
        ) : (
          <div className={styles.iconWrap} aria-hidden>
            {icon ?? <WarningIcon />}
          </div>
        )}
        <h3 className={styles.heading} data-testid={`${testId}-title`}>
          {title}
        </h3>
        <div className={styles.body}>
          <p className={styles.text} data-testid={`${testId}-description`}>
            {description}
          </p>
          {status && (
            <p className={styles.status} role="status" data-testid={`${testId}-status`}>
              {status}
            </p>
          )}
          {children}
        </div>
        <ModalFooter
          className={cx(shared.modalActions, styles.actions)}
          data-single={(!cancel || !confirm) && !fillActions ? '' : undefined}
          data-spread={spreadActions && cancel && confirm ? '' : undefined}
        >
          {cancel && (
            <Button
              variant="outline"
              size="md"
              viewport="responsive"
              disabled={busy}
              data-testid={cancel.testId}
              onClick={cancel.onClick}
            >
              {cancel.label}
            </Button>
          )}
          {confirm && (
            <Button
              size="md"
              viewport="responsive"
              loading={busy}
              disabled={confirm.disabled}
              data-testid={confirm.testId}
              onClick={confirm.onClick}
            >
              {confirm.label}
            </Button>
          )}
        </ModalFooter>
      </div>
    </Modal>
  )
}

import { useEffect, type ReactNode } from 'react'
import { Button } from '../Button'
import { Confetti } from '../Confetti'
import { WarningIcon } from '../Icons'
import { Modal } from '../Modal'
import { cx } from '@/data/lib/creators/cx'
import { useNotifications } from '@/data/lib/creators/notifications'
import styles from './ConfirmModal.module.css'
import shared from '../../styles/shared.module.css'

type Action = {
  label: string
  onClick: () => void
  testId: string
}

type Props = {
  title: string
  description: ReactNode
  art?: { src: string }
  icon?: ReactNode
  error?: string | null
  children?: ReactNode
  busy?: boolean
  showClose?: boolean
  celebrate?: boolean
  onClose: () => void
  cancel?: Action
  confirm?: Action
  size?: 'default' | 'medium'
  spreadActions?: boolean
  fillActions?: boolean
  testId: string
}

export function ConfirmModal({
  title,
  description,
  art,
  icon,
  error,
  children,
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
          {children}
        </div>
        <div
          className={cx(shared.modalActions, styles.actions)}
          data-single={(!cancel || !confirm) && !fillActions ? '' : undefined}
          data-spread={spreadActions && cancel && confirm ? '' : undefined}
        >
          {cancel && (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              data-testid={cancel.testId}
              onClick={cancel.onClick}
            >
              {cancel.label}
            </Button>
          )}
          {confirm && (
            <Button type="button" loading={busy} data-testid={confirm.testId} onClick={confirm.onClick}>
              {confirm.label}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  )
}

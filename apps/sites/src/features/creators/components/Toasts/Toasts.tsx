import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Toast as ToastCard } from '@dcl/one-ui'
import { InfoRoundedIcon as InfoIcon, WarningRoundedIcon as WarnIcon } from '../Icons'
import { useTopLayer } from '../Modal'
import { useNotifications, type Toast } from '@/data/lib/creators/notifications'
import { useTranslation } from '@/data/lib/creators/intl'
import styles from './Toasts.module.css'

const VARIANTS = { success: 'confirmation', error: 'error' } as const

const ICONS = {
  warn: <WarnIcon className={styles.icon} data-type="warn" />,
  info: <InfoIcon className={styles.icon} data-type="info" />
}

function ToastItem({ toast }: { toast: Toast }) {
  const dismissToast = useNotifications(state => state.dismissToast)
  const { t } = useTranslation()
  const { type } = toast
  return (
    <ToastCard
      placement="inline"
      role={type === 'error' ? 'alert' : 'status'}
      variant={type === 'success' || type === 'error' ? VARIANTS[type] : 'text'}
      icon={type === 'warn' || type === 'info' ? ICONS[type] : undefined}
      messageKey={toast.id}
      duration={toast.durationMs}
      onClose={() => dismissToast(toast.id)}
      closeButton
      closeLabel={t('modal.close')}
      data-testid="toast"
      data-type={type ?? undefined}
    >
      {toast.message}
    </ToastCard>
  )
}

/** The toasts sit in one element that moves into the open dialog and back, so a toast keeps its time as dialogs change. */
function ToastStack({ toasts }: { toasts: Toast[] }) {
  const layer = useTopLayer()
  const home = useRef<HTMLDivElement>(null)
  const [host] = useState(() => document.createElement('div'))
  useLayoutEffect(() => {
    const parent = layer ?? home.current
    if (!parent || host.parentElement === parent) return
    parent.append(host)
    // A moved toast gets no leave or blur event, and would keep waiting for a reader who is no longer on it.
    for (const toast of host.querySelectorAll('[data-testid="toast"] > *')) {
      toast.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }))
      toast.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    }
  }, [host, layer])
  useLayoutEffect(() => () => host.remove(), [host])
  return (
    <div ref={home}>
      {createPortal(
        <div className={styles.stack} data-testid="toasts">
          {toasts.map(toast => (
            <ToastItem key={toast.id} toast={toast} />
          ))}
        </div>,
        host
      )}
    </div>
  )
}

/** Global toast outlet, fed by the lib/notifications store. Mounted once in App; it draws in the open dialog, if any. */
export function Toasts() {
  const toasts = useNotifications(state => state.toasts)
  return toasts.length === 0 ? null : <ToastStack toasts={toasts} />
}

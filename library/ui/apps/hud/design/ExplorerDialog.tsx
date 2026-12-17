// The HUD's message dialog drawn as the design system's Explorer modal (no title bar): the centred title, the message
// under it and the buttons, equal and full width, closing the card. It has no close button: the buttons dismiss it,
// and whoever hosts it (PopupHost, or a self-contained surface) keeps Escape and the scrim.

import type { ReactNode } from 'react'
import { Modal, ModalActions } from './Modal'
import dialog from './ExplorerDialog.module.css'

export interface ExplorerDialogProps {
  title: ReactNode
  /** The message under the title; a string is the accessible name's fallback when `ariaLabel` is unset. */
  children?: ReactNode
  /** The buttons, left to right; give them `size="dialog"`. Without any, the content sits 32px from the edges. */
  actions?: ReactNode
  /** Wider than the modal's 600px, up to its 800px. */
  width?: number
  role?: 'dialog' | 'alertdialog'
  ariaLabel?: string
  className?: string
  /** `false` sets `aria-modal="false"`, for a card drawn in place. */
  modal?: boolean
}

export function ExplorerDialog({ title, children, actions, width, role = 'dialog', ariaLabel, className = '', modal }: ExplorerDialogProps) {
  return (
    <Modal look="explorer" width={width} className={[dialog.card, actions == null && dialog.noActions, className].filter(Boolean).join(' ')} role={role} modal={modal} ariaLabel={ariaLabel ?? (typeof title === 'string' ? title : undefined)}>
      <h2 className={`${dialog.heading} ${dialog.wide}`}>{title}</h2>
      {children != null && children !== false && <div className={dialog.body}>{children}</div>}
      {actions != null && (
        <ModalActions equal className={dialog.actions}>
          {actions}
        </ModalActions>
      )}
    </Modal>
  )
}

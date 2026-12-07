import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Modal as SharedModal } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { track } from '@/data/lib/creators/analytics'
import { portalRoot } from '../../portalRoot'

type Props = {
  title: string
  onClose: () => void
  children: ReactNode
  /** Blocks every close affordance (✕, Escape, scrim) while a submit is in flight. */
  closeDisabled?: boolean
  /** 'medium' for success dialogs, 'large' for wizards, 'wide' for editor-style dialogs (add items); default is the 560px form dialog. */
  size?: 'default' | 'medium' | 'large' | 'wide'
  /** Renders no title bar (confirm/error dialogs); `title` still labels the dialog for a11y. */
  hideTitle?: boolean
  /** With `hideTitle`, still shows a floating ✕ in the dialog corner. */
  showClose?: boolean
  /** Drops the ✕ from the title bar, for work that can't be interrupted. */
  hideClose?: boolean
  /** Tighter dialog padding for small form dialogs (sell, send, update price). */
  compact?: boolean
  /** Removes the dialog padding so children can draw edge-to-edge panes; the title bar keeps its own. */
  flush?: boolean
  testId?: string
}

export function Modal({
  title,
  onClose,
  children,
  closeDisabled = false,
  size = 'default',
  hideTitle = false,
  showClose = false,
  hideClose = false,
  compact = false,
  flush = false,
  testId = 'modal'
}: Props) {
  const { t } = useTranslation()

  useEffect(() => {
    track('bd_modal_opened', { name: testId })
    return () => { track('bd_modal_closed', { name: testId }) }
  }, [testId])

  if (typeof document === 'undefined') return null

  return createPortal(
    <SharedModal
      layout="creator"
      title={title}
      titleHidden={hideTitle}
      closeButton={hideTitle ? showClose : !hideClose}
      closeLabel={t('modal.close')}
      closeButtonTestId={`${testId}-close`}
      creatorSize={size}
      creatorCompact={compact}
      creatorFlush={flush}
      dismissible={!closeDisabled}
      data-testid={testId}
      onClose={onClose}
    >
      {children}
    </SharedModal>,
    portalRoot()
  )
}

import { useEffect, useRef, useState, type PointerEventHandler, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Modal, useModalDismiss } from '@dcl/one-ui'
import { portalRoot } from '../../portalRoot'
import { addTopLayer } from './topLayer'
import styles from './Modal.module.css'

type Props = {
  /** Names the dialog; the panel draws its own visible title, hidden from assistive technology. */
  title: string
  onClose: () => void
  /** Blocks every close affordance while a submit is in flight. */
  closeDisabled?: boolean
  /** The panel drawn in the children. It takes the first focus, so a reader starts at the dialog's name. */
  panelRef: RefObject<HTMLElement | null>
  /** Refuses a press on the scrim that should do something else first, such as folding a calendar. */
  onScrimPointerDown?: PointerEventHandler<HTMLDivElement>
  scrimTestId?: string
  children: ReactNode
}

/** The shared Modal without a surface of its own, under the creators dialogs' scrim: each dialog draws its panel in it. */
export function ModalOverlay({ title, onClose, closeDisabled = false, panelRef, children, ...scrim }: Props) {
  return createPortal(
    <Modal
      layout="bare"
      className={styles.overlay}
      title={title}
      onClose={onClose}
      dismissible={!closeDisabled}
      closeOnBackdrop={false}
      panelRef={panelRef}
      initialFocusRef={panelRef}
      quietFocus
    >
      <Scrim {...scrim}>{children}</Scrim>
    </Modal>,
    portalRoot()
  )
}

function Scrim({
  onScrimPointerDown,
  scrimTestId,
  children
}: Pick<Props, 'onScrimPointerDown' | 'scrimTestId' | 'children'>) {
  const dismiss = useModalDismiss()
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  // A press that starts in the panel and ends on the scrim, such as a text selection, closes nothing.
  const pressed = useRef(false)
  useEffect(() => (element ? addTopLayer(element) : undefined), [element])
  return (
    <div
      className={styles.scrim}
      ref={setElement}
      data-testid={scrimTestId}
      onPointerDown={event => {
        onScrimPointerDown?.(event)
        pressed.current = event.target === event.currentTarget && !event.defaultPrevented
      }}
      onClick={event => {
        const outside = pressed.current && event.target === event.currentTarget
        pressed.current = false
        if (outside) dismiss()
      }}
    >
      {children}
    </div>
  )
}

// Beside Tooltip, not Modal: Creator Hub builds Tooltip from source and serves and tracks only this folder.
import { createContext, useContext, useEffect, useRef } from 'react'

type ModalOverlay = {
  portal: HTMLDialogElement | null
  register: (dismiss: () => void) => () => void
}

export const ModalPortalContext = createContext<ModalOverlay | null>(null)

export function useModalEscape(open: boolean, dismiss: () => void) {
  const modal = useContext(ModalPortalContext)
  const latest = useRef(dismiss)
  useEffect(() => {
    latest.current = dismiss
  }, [dismiss])
  useEffect(() => {
    if (open) return modal?.register(() => latest.current())
  }, [modal, open])
  return modal
}

/** Whether this renders inside the shared Modal, whose dialog is then the modal one: a card inside it is not. */
export function useInsideModal(): boolean {
  return useContext(ModalPortalContext) !== null
}

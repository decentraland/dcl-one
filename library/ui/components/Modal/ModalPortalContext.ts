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

import { createContext, useContext, useEffect, useRef } from 'react'

type ModalOverlay = {
  portal: HTMLDialogElement | null
  register: (dismiss: () => void, keepPriority?: boolean) => () => void
}

export const ModalPortalContext = createContext<ModalOverlay | null>(null)

export function useModalEscape(open: boolean, dismiss: () => void, keepPriority = false) {
  const modal = useContext(ModalPortalContext)
  const latest = useRef(dismiss)
  useEffect(() => {
    latest.current = dismiss
  }, [dismiss])
  useEffect(() => {
    if (open) return modal?.register(() => latest.current(), keepPriority)
  }, [modal, open, keepPriority])
  return modal
}

/** Portals made by a feature inside a dialog belong to that dialog's top layer. */
export function useModalPortalTarget(): HTMLDialogElement | null {
  return useContext(ModalPortalContext)?.portal ?? null
}

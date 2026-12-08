
import { useEffect, useRef } from 'react'
import { isInputLocked } from '@explorer-core/lib/inputLock'

export interface WindowKeyDownOptions {
  /** Capture phase — needed to beat the engine's own handlers on the shared window. Default true. */
  capture?: boolean
  enabled?: boolean
}

export function useWindowKeyDown(handler: (e: KeyboardEvent) => void, options: WindowKeyDownOptions = {}): void {
  const { capture = true, enabled = true } = options
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!enabledRef.current) return
      if (isInputLocked()) return
      handlerRef.current(e)
    }
    window.addEventListener('keydown', onKeyDown, capture)
    return () => window.removeEventListener('keydown', onKeyDown, capture)
  }, [capture])
}

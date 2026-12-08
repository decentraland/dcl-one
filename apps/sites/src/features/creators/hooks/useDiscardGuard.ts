import { useEffect, useRef, useState } from 'react'
import { installBackGuard } from '@/data/lib/creators/backGuard'
import { useBeforeUnloadGuard } from './useBeforeUnloadGuard'

export type DiscardGuardState = 'editing' | 'busy' | 'failed' | 'done'

type Options = {
  state: DiscardGuardState
  dirty: boolean
  pending?: boolean
  onClose: () => void
}

export function useDiscardGuard({ state, dirty, pending = false, onClose }: Options) {
  const [isDiscardRequested, setDiscardOpen] = useState(false)
  const isDiscardOpen = isDiscardRequested && state === 'editing'
  useBeforeUnloadGuard(pending || (dirty && (state === 'editing' || state === 'failed')))

  function requestClose() {
    if (state === 'done' || state === 'failed') return onClose()
    if (state !== 'editing' || isDiscardOpen) return
    if (dirty) setDiscardOpen(true)
    else onClose()
  }

  const requestCloseRef = useRef(requestClose)
  requestCloseRef.current = requestClose
  useEffect(() => installBackGuard(() => requestCloseRef.current()), [])

  return { isDiscardOpen, requestClose, keepEditing: () => setDiscardOpen(false) }
}

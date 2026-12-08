import { useEffect, useState } from 'react'
import { gifting } from '@hud-host'
import type { PendingGift } from '@explorer-core/hostContract'
import { useOptionalSession } from '../session/SessionContext'

export function useGiftingAvailable(): boolean {
  const session = useOptionalSession()
  const signIn = `${session?.phase ?? ''}|${session?.login.account ?? ''}`
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    setAvailable(false)
    if (!gifting) return
    let alive = true
    void gifting.available().then(
      (yes) => alive && setAvailable(yes),
      () => {}
    )
    return () => {
      alive = false
    }
  }, [signIn])
  return gifting != null && available
}

export function usePendingGifts(): readonly PendingGift[] {
  const [pending, setPending] = useState<readonly PendingGift[]>([])
  useEffect(() => {
    if (!gifting) return
    let alive = true
    const add = (gift: PendingGift): void =>
      setPending((list) => (list.some((p) => p.urn === gift.urn && p.transferredAt === gift.transferredAt) ? list : [...list, gift]))
    const stop = gifting.onSent(add)
    void gifting.pending().then(
      (known) => alive && known.forEach(add),
      () => {}
    )
    return () => {
      alive = false
      stop()
    }
  }, [])
  return pending
}

import { useCallback, useEffect, useState } from 'react'
import { donations } from '@hud-host'
import type { DonatePlace } from '@explorer-core/hostContract'
import { useOptionalSession } from '../session/SessionContext'

export const TIP_EMOTE = 'urn:decentraland:off-chain:base-emotes:money'

export function useDonate(
  place: DonatePlace | null,
  { keepWhileAsking = false }: { keepWhileAsking?: boolean } = {}
): { visible: boolean; open: (input?: 'pointer' | 'keyboard') => void } {
  const key = place ? JSON.stringify(place) : null
  const session = useOptionalSession()
  const signIn = `${session?.phase ?? ''}|${session?.login.account ?? ''}`
  const [available, setAvailable] = useState(false)
  const [shown, setShown] = useState(false)
  useEffect(() => {
    setAvailable(false)
    if (!donations) return
    let alive = true
    void donations.available().then(
      (yes) => alive && setAvailable(yes),
      () => {}
    )
    return () => {
      alive = false
    }
  }, [signIn])
  useEffect(() => {
    if (!donations || !key || !available) {
      setShown(false)
      return
    }
    if (!keepWhileAsking) setShown(false)
    let alive = true
    const target = JSON.parse(key) as DonatePlace
    void donations.tippable(target).then(
      (yes) => alive && setShown(yes),
      () => alive && setShown(false)
    )
    return () => {
      alive = false
    }
  }, [key, keepWhileAsking, available])
  const open = useCallback(
    (input?: 'pointer' | 'keyboard') => {
      if (!donations || !key) return
      donations.open(JSON.parse(key) as DonatePlace, input).catch((e: unknown) => console.warn('[donate] could not open', e))
    },
    [key]
  )
  return { visible: donations != null && key != null && shown, open }
}

export function useTipEmote(play: (urn: string) => void): void {
  useEffect(() => donations?.onSent(() => play(TIP_EMOTE)), [play])
}

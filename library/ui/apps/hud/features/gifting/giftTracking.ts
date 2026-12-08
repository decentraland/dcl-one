import { useEffect, useRef } from 'react'
import { gifting } from '@hud-host'
import type { GiftTransferState } from '@explorer-core/hostContract'
import type { UiSound } from '@explorer-core/engine/protocol'
import { track } from '@explorer-core/lib/analytics'

export interface GiftDescription {
  item: string
  receiver: string
  kind: 'wearable' | 'emote'
}

const EVENT: Record<GiftTransferState, string> = {
  started: 'sent_gift',
  sent: 'successful_gift',
  failed: 'failed_gift',
  cancelled: 'canceled_gift'
}

export const GIFT_SOUND: UiSound = 'giftPopup'

let described: (GiftDescription & { token: string }) | null = null

export function describeGift(token: string, gift: GiftDescription): void {
  described = { token, ...gift }
}

export function useGiftTransfers(sender: string | undefined, playSound: (sound: UiSound) => void): void {
  const from = useRef(sender)
  from.current = sender
  useEffect(
    () =>
      gifting?.onTransfer((token, state) => {
        if (state === 'sent') playSound(GIFT_SOUND)
        if (described?.token !== token) return
        track(EVENT[state], { item: described.item, sender: from.current ?? '', receiver: described.receiver, item_type: described.kind })
        if (state === 'sent') described = null
      }),
    [playSound]
  )
}

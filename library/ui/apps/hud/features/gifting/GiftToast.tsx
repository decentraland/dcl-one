// The toast of a gift that arrived: a pill at the top centre naming who sent it, drawn by the new-notification
// toast host (../notifications/NotificationToast) in the gift's turn. It plays the gift sound as it shows. Clicking
// it opens the gift-received popup; nothing opens on its own, so a gift never covers the world.

import { SpecialNotification } from '@dcl/one-ui'
import { useEffect } from 'react'
import { shortAddr } from '@explorer-core/lib/identity'
import { knownUserColor, useProfile } from '../session/profileStore'
import { useOptionalSession } from '../session/SessionContext'
import { GIFT_ON_ITS_WAY, type GiftNotice } from './GiftReceivedPopup'
import { GIFT_SOUND } from './giftTracking'
import giftThumbnail from '../../assets/gifting/gift-thumbnail.png'

export function GiftToast({
  gift,
  label,
  onClick
}: {
  gift: GiftNotice
  /** The toast's accessible name: the notification's title and body. */
  label: string
  onClick: () => void
}): React.JSX.Element {
  const sender = useProfile(gift.senderAddress)
  const playSound = useOptionalSession()?.playSound
  useEffect(() => playSound?.(GIFT_SOUND), [playSound])

  return (
    <SpecialNotification
      image={giftThumbnail}
      openLabel={label}
      onOpen={onClick}
      title={
        <>
          {sender?.name ? (
            <b style={{ color: knownUserColor(gift.senderAddress, sender.name) }}>{sender.name}</b>
          ) : (
            <b>{shortAddr(gift.senderAddress)}</b>
          )}{' '}
          sent you something! {GIFT_ON_ITS_WAY}
        </>
      }
    />
  )
}

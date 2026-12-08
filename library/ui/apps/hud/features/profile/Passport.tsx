import { offersInvite, useInviteToCommunityItems } from '../communities/InviteToCommunity'
import { useEffect, useRef, useState } from 'react'
import { openPopup, showConfirm } from '../../design'
import { useSession } from '../session/SessionContext'
import { requestPassport, useProfile } from '../session/profileStore'
import { relationshipOf } from '@explorer-core/lib/relationship'
import { track } from '@explorer-core/lib/analytics'
import { openNameEdit } from './NameEditModal'
import { ProfilePassport, type PassportTab } from './ProfilePassport'
import { PassportAvatar, playPassportEmote } from './PassportAvatar'
import styles from './ProfilePassport.module.css'
import type { Profile } from '@explorer-core/engine/protocol'
import { splitName, userColor } from '@explorer-core/lib/identity'
import { hexToColor3 } from '@explorer-core/lib/color'
import { confirmBlock, confirmUnblock, confirmUnfriend, reportUser } from '../friends/friendDialogs'
import { openFriendRequest } from '../friends/FriendRequestPopup'
import { startCallWith } from '../voiceChat/callGate'
import { openGiftPicker } from '../gifting/GiftPicker'
import { useGiftingAvailable } from '../gifting/useGifting'
import { canJumpToFriend, jumpToFriend } from '../friends/jumpToFriend'
import { travelToPhoto } from '../gallery/reelActions'

const AVATAR_WAIT_MS = 5000

export function Passport({
  userId,
  onClose,
  onDirtyChange,
  discarded,
  initialTab
}: {
  userId: string
  initialTab?: PassportTab
  onClose: () => void
  onDirtyChange?: (dirty: boolean) => void
  discarded?: { current: boolean }
}): React.JSX.Element {
  const session = useSession()
  const { requestOwnedNames } = session.profile
  useEffect(() => {
    requestPassport(userId)
  }, [userId])

  const a = userId.toLowerCase()
  const isSelf = !!session.profile.data && session.profile.data.address.toLowerCase() === a
  const known = useProfile(userId)
  const canGift = useGiftingAvailable() && !isSelf
  const stored: Profile =
    known ??
    (isSelf && session.profile.data
      ? session.profile.data
      : { address: userId, name: userId, hasClaimedName: false, isGuest: false })

  // Name colour: previewed here, saved once on close. Every close path unmounts this, so the save runs in the cleanup.
  const [pickedColor, setPickedColor] = useState<string | null>(null)
  const pickedRef = useRef(pickedColor)
  pickedRef.current = pickedColor
  const saveNameColorRef = useRef(session.profile.saveNameColor)
  saveNameColorRef.current = session.profile.saveNameColor
  const claimedRef = useRef(stored.hasClaimedName)
  claimedRef.current = stored.hasClaimedName
  const shownRef = useRef(userColor(stored.address, stored.name, stored.hasClaimedName, stored.nameColor))
  shownRef.current = userColor(stored.address, stored.name, stored.hasClaimedName, stored.nameColor)
  const ownRef = useRef(isSelf)
  ownRef.current = isSelf
  const meKnown = session.profile.data != null
  const reported = useRef<string | null>(null)
  useEffect(() => {
    if (!meKnown || reported.current === a) return
    reported.current = a
    track(isSelf ? 'profile_opened' : 'passport_opened', { receiver_id: userId })
  }, [a, userId, isSelf, meKnown])
  useEffect(
    () => () => {
      const picked = pickedRef.current
      if (picked == null || discarded?.current === true || !claimedRef.current || !ownRef.current) return
      if (picked.toLowerCase() === shownRef.current.toLowerCase()) return
      saveNameColorRef.current(hexToColor3(picked))
    },
    [discarded]
  )
  const profile: Profile = pickedColor != null ? { ...stored, nameColor: hexToColor3(pickedColor) } : stored
  const friendUser = { address: userId, name: profile.name, picture: profile.picture }
  const inviteItems = useInviteToCommunityItems(userId, offersInvite(isSelf))
  const { loadMutuals } = session.friends
  useEffect(() => {
    if (meKnown && !isSelf) loadMutuals(userId)
  }, [meKnown, isSelf, userId, loadMutuals])

  useEffect(() => {
    if (isSelf) requestOwnedNames()
  }, [isSelf, requestOwnedNames])

  const { look } = stored
  const read = look != null || stored.equippedWearables !== undefined || stored.badges !== undefined
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), AVATAR_WAIT_MS)
    return () => clearTimeout(timer)
  }, [])
  const avatarName = splitName(profile.name).base

  return (
    <ProfilePassport
      profile={profile}
      isSelf={isSelf}
      avatar={look != null ? (slot) => <PassportAvatar look={look} name={avatarName} {...slot} /> : undefined}
      avatarPending={!read && !waited}
      onPlayEmote={look != null ? playPassportEmote : undefined}
      initialTab={initialTab}
      onDirtyChange={onDirtyChange}
      editing={
        isSelf && session.profile.data != null
          ? {
              saving: session.profile.saving,
              error: session.profile.saveError,
              save: session.profile.save,
              dismissError: session.profile.dismissSaveError,
              editName: () => void openNameEdit(),
              pickNameColor: setPickedColor
            }
          : undefined
      }
      relationship={relationshipOf(session.friends, userId)}
      blockedBy={session.friends.blockedBy.includes(a)}
      onAddFriend={() => openFriendRequest('send', friendUser)}
      onMessage={(a) => {
        onClose()
        session.chat.openConversation(a)
      }}
      onCall={(a) => {
        onClose()
        startCallWith(session, a)
      }}
      onUnfriend={() => void confirmUnfriend(friendUser).then((ok) => ok && session.friends.act('delete', userId))}
      onCancelRequest={() => session.friends.act('cancel', userId)}
      onAcceptRequest={() => openFriendRequest('accept', friendUser)}
      onUnblock={() => void confirmUnblock(splitName(friendUser.name).base).then((ok) => ok && session.friends.act('unblock', userId))}
      onBlock={() => void confirmBlock(splitName(friendUser.name).base).then((ok) => ok && session.friends.act('block', userId))}
      onReport={() => void reportUser(session.profile.data?.address, userId, session.openExternalUrl)}
      onJump={
        !isSelf && canJumpToFriend(session.friends, userId)
          ? (a) => void jumpToFriend(session.map, a, 'passport').then((to) => to != null && onClose())
          : undefined
      }
      onGift={
        canGift
          ? (a) => {
              onClose()
              openGiftPicker({ address: a, name: friendUser.name })
            }
          : undefined
      }
      inviteItems={inviteItems}
      mutuals={isSelf ? undefined : session.friends.mutuals[a]}
      onClose={onClose}
      photoActions={{
        setPublic: session.gallery.setPublic,
        remove: session.gallery.remove,
        metas: session.gallery.metas,
        loadPhoto: session.gallery.loadPhoto,
        loadWearables: session.gallery.loadWearables,
        onJumpIn: (place) => {
          if (travelToPhoto(place, session.map) === 'refused') return false
          onClose()
          return true
        },
        onViewPerson: (u) => openPassport(u.address)
      }}
    />
  )
}

export function openPassport(userId: string, tab?: PassportTab): () => void {
  // Unsaved edits. A scrim click is refused; a deliberate close (×, Escape, Cancel) asks first.
  const dirty = { current: false }
  const discarded = { current: false }
  return openPopup(
    (close) => (
      <Passport
        userId={userId}
        initialTab={tab}
        onClose={close}
        discarded={discarded}
        onDirtyChange={(d) => {
          dirty.current = d
        }}
      />
    ),
    {
      className: styles.scrim,
      backdropClickCloses: () => !dirty.current,
      confirmClose: () =>
        !dirty.current ||
        showConfirm({
          title: 'Discard changes?',
          body: 'Your edits to this profile will be lost.',
          confirmLabel: 'Discard',
          cancelLabel: 'Keep editing'
        }).then((ok) => {
          if (ok) discarded.current = true
          return ok
        })
    }
  )
}

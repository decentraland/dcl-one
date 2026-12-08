import { openPopup } from '../../design'
import { relationshipOf } from '@explorer-core/lib/relationship'
import { useSession } from '../session/SessionContext'
import { useProfile } from '../session/profileStore'
import { openPassport } from '../profile/Passport'
import { ProfileCardPresentation, type CardAction, type ChatUser, type MenuContext } from '../chat/ProfileCardPresentation'
import { confirmBlock, confirmUnfriend, reportUser } from '../friends/friendDialogs'
import { openFriendRequest } from '../friends/FriendRequestPopup'
import { splitName } from '@explorer-core/lib/identity'
import { startCallWith } from '../voiceChat/callGate'
import { offersInvite, useInviteToCommunityItems } from '../communities/InviteToCommunity'
import { openGiftPicker } from '../gifting/GiftPicker'
import { useGiftingAvailable } from '../gifting/useGifting'
import { canJumpToFriend, jumpToFriend } from '../friends/jumpToFriend'

export function ProfileCard({
  userId,
  x,
  y,
  above,
  context,
  communityActions,
  invite = true,
  gift = true,
  onMessage,
  onCall,
  onClose
}: {
  userId: string
  x: number
  y: number
  above?: boolean
  context?: MenuContext
  communityActions?: CardAction[]
  invite?: boolean
  gift?: boolean
  onMessage?: (address: string) => void
  onCall?: (address: string) => void
  onClose: () => void
}): React.JSX.Element {
  const session = useSession()
  const known = useProfile(userId)
  const user: ChatUser = { address: userId, name: known?.name ?? userId, picture: known?.picture, claimed: known?.hasClaimedName, nameColor: known?.nameColor }
  const act = session.friends.act
  const isMe = session.profile.data?.address?.toLowerCase() === userId.toLowerCase()
  const inviteItems = useInviteToCommunityItems(userId, invite && offersInvite(isMe, context))
  const canGift = useGiftingAvailable() && gift && !isMe
  return (
    <ProfileCardPresentation
      user={user}
      x={x}
      y={y}
      above={above}
      context={context}
      communityActions={communityActions}
      inviteItems={inviteItems}
      me={session.profile.data}
      relationship={relationshipOf(session.friends, userId)}
      blockedBy={session.friends.blockedBy.includes(userId.toLowerCase())}
      onAddFriend={(u) => openFriendRequest('send', u)}
      onUnfriend={(u) => void confirmUnfriend(u).then((ok) => ok && act('delete', u.address))}
      onCancelRequest={(u) => act('cancel', u.address)}
      onAcceptRequest={(u) => openFriendRequest('accept', u)}
      onBlock={(u) => void confirmBlock(splitName(u.name).base).then((ok) => ok && act('block', u.address))}
      onReport={(u) => void reportUser(session.profile.data?.address, u.address, session.openExternalUrl)}
      onMention={session.chat.mention}
      onMessage={(u) => (onMessage != null ? onMessage(u.address) : session.chat.openConversation(u.address))}
      onCall={(u) => (onCall != null ? onCall(u.address) : startCallWith(session, u.address))}
      onGift={canGift ? (u) => openGiftPicker({ address: u.address, name: u.name }) : undefined}
      hushed={session.nearbyMutes.muted.has(userId.toLowerCase())}
      onSetHushed={(u, hushed) => session.nearbyMutes.set(u.address, hushed)}
      onJump={canJumpToFriend(session.friends, userId)
        ? (u) => void jumpToFriend(session.map, u.address, context === 'community' ? 'community_members_context_menu' : 'user_context_menu')
        : undefined}
      onViewProfile={() => openPassport(userId)}
      onClose={onClose}
    />
  )
}

export interface ProfileCardOptions {
  above?: boolean
  context?: MenuContext
  communityActions?: CardAction[]
  invite?: boolean
  gift?: boolean
  onMessage?: (address: string) => void
  onCall?: (address: string) => void
  onClose?: () => void
}

export function openProfileCard(userId: string, x: number, y: number, opts: ProfileCardOptions = {}): () => void {
  return openPopup(
    (close) => <ProfileCard userId={userId} x={x} y={y} above={opts.above} context={opts.context} communityActions={opts.communityActions} invite={opts.invite} gift={opts.gift} onMessage={opts.onMessage} onCall={opts.onCall} onClose={close} />,
    { dim: false, onClose: opts.onClose }
  )
}

import { showToast } from '../../design'
import type { DmUserState, VoiceChatActionWire, VoiceChatState } from '@explorer-core/engine/protocol'
import type { EngineSession, VoiceChatSession } from '../session/useEngineSession'
import { dmRefusal } from '../chat/dmStateCopy'

export type CallGate = { allowed: true; reason?: undefined } | { allowed: false; reason: string }

export function callGate(
  voice: VoiceChatState | null,
  partner: { state: DmUserState | null; online: boolean } | undefined,
  isGuest: boolean
): CallGate {
  if (isGuest) return { allowed: false, reason: 'Voice chat is not available for guest accounts.' }
  if (voice == null) return { allowed: false, reason: 'Voice chat is not available.' }
  if (voice != null && voice.kind === 'community' && voice.status !== 'disconnected' && voice.status !== 'busy' && voice.status !== 'genericError') {
    return { allowed: false, reason: 'Leave the community stream to start a call.' }
  }
  if (voice != null && voice.kind === 'private' && voice.status !== 'disconnected' && voice.status !== 'busy' && voice.status !== 'genericError') {
    return { allowed: false, reason: 'You are already in a call.' }
  }
  if (partner == null || partner.state == null) return { allowed: true }
  if (partner.state === 'connected') return partner.online ? { allowed: true } : { allowed: false, reason: dmRefusal('disconnected', 'call') }
  return { allowed: false, reason: dmRefusal(partner.state, 'call') }
}

export function streamGate(voice: VoiceChatState | null, isGuest: boolean): CallGate {
  if (isGuest) return { allowed: false, reason: 'Voice chat is not available for guest accounts.' }
  if (voice == null) return { allowed: false, reason: 'Voice chat is not available.' }
  return { allowed: true }
}

export function streamPending(voice: VoiceChatState | null): boolean {
  return voice?.status === 'startingCall' && voice.kind === 'community'
}

export function streamAct(voiceChat: VoiceChatSession, action: Extract<VoiceChatActionWire, { op: 'startCommunityCall' | 'joinCommunityCall' }>): void {
  const gate = streamGate(voiceChat.state, voiceChat.guest)
  if (!gate.allowed) showToast(gate.reason, { tone: 'error' })
  else if (!streamPending(voiceChat.state)) voiceChat.act(action)
}

export function streamLive(voiceChat: Pick<VoiceChatSession, 'active' | 'activeLoaded'> | undefined, communityId: string, snapshot?: boolean): boolean {
  const listed = voiceChat?.active.some((c) => c.communityId === communityId) === true
  if (voiceChat?.activeLoaded === true) return listed
  return listed || snapshot === true
}

export function voiceActive(voice: VoiceChatState | null): boolean {
  return voice != null && voice.status !== 'disconnected' && voice.status !== 'busy' && voice.status !== 'genericError'
}

export function inCommunityStream(voice: VoiceChatState | null, communityId: string): boolean {
  return voiceActive(voice) && voice?.kind === 'community' && voice.communityId === communityId
}

export function callingAlready(voice: VoiceChatState | null, address: string): boolean {
  return (
    voice?.kind === 'private' &&
    (voice.status === 'startingCall' || voice.status === 'startedCall') &&
    voice.peer?.toLowerCase() === address.toLowerCase()
  )
}

/** What the HUD knows of a user to call: their DM tab's state, or that the local user blocked them.
 *  A user never messaged has no state yet; the social service still refuses what it must. */
function knownPartner(session: EngineSession, address: string): { state: DmUserState | null; online: boolean } | undefined {
  const a = address.toLowerCase()
  const known = session.chat.conversations.find((c) => c.address === a)
  if (session.friends.blocked.some((b) => b.toLowerCase() === a)) return { state: 'blockedByOwnUser', online: known?.online ?? false }
  return known
}

export function startCallWith(session: EngineSession, address: string): void {
  if (callingAlready(session.voiceChat.state, address)) {
    session.chat.openConversation(address)
    return
  }
  const gate = callGate(session.voiceChat.state, knownPartner(session, address), session.profile.data?.isGuest === true)
  if (!gate.allowed) {
    showToast(gate.reason, { tone: 'error' })
    return
  }
  session.chat.openConversation(address)
  session.voiceChat.act({ op: 'startPrivateCall', address })
}

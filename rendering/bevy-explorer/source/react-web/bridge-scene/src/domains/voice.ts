// Voice activity: who is talking right now.
//   from: BevyApi.getVoiceStream() (LiveKit active-speaker changes, local player included)
//   to:   the page (Nearby list); the engine draws the nametag badge by the same rule (isSpeaking, isSpeakingInCall)
import { BevyApi } from '../bevy-api'
import { relay } from '../system-helpers'
import type { Ctx } from '../bridge'

// comms `VOICE_CHAT_CHANNEL`: calls and community streams, which neither a nearby mute nor a scene's nearby-voice toggle silences.
const CALL_CHANNEL = 'voice-chat'

const nearby = new Set<string>()
const call = new Set<string>()
let sceneBlocked = false
let hearingOff = false
let send: Ctx['send'] | undefined

function nearbyOff(): boolean {
  return sceneBlocked || hearingOff
}

/** The rule the engine's nametag badge follows too: a call speaker always shows, a nearby one unless nearby voice is off, by the scene or by the player's Hear others. */
function shown(address: string): boolean {
  return call.has(address) || (!nearbyOff() && nearby.has(address))
}

function setNearbyOff(change: () => void): void {
  const was = nearbyOff()
  change()
  const off = nearbyOff()
  if (off === was) return
  for (const address of nearby) {
    if (!call.has(address)) send?.({ kind: 'voiceActivity', address, active: !off })
  }
}

export function isSpeaking(address: string): boolean {
  return shown(address.toLowerCase())
}

/** Nearby speakers stop showing as speaking while the scene blocks nearby voice, and show again after. */
export function setNearbyVoiceBlocked(blocked: boolean): void {
  setNearbyOff(() => {
    sceneBlocked = blocked
  })
}

/** Nearby speakers stop showing as speaking while the player's Hear others is off, and show again after. */
export function setNearbyHearingOff(off: boolean): void {
  setNearbyOff(() => {
    hearingOff = off
  })
}

export function isSpeakingInCall(address: string): boolean {
  return call.has(address.toLowerCase())
}

export function registerVoice(ctx: Ctx): void {
  send = ctx.send
  // A reopened stream only reports new changes, so whoever was talking is reset first.
  const open = async (): Promise<Awaited<ReturnType<typeof BevyApi.getVoiceStream>>> => {
    for (const address of new Set([...nearby, ...call])) {
      if (shown(address)) ctx.send({ kind: 'voiceActivity', address, active: false })
    }
    nearby.clear()
    call.clear()
    return await BevyApi.getVoiceStream()
  }
  // The engine reports each room a peer talks in separately, so the page hears only a change of the combined answer.
  relay('voice', open, (v) => {
    const address = v.sender_address.toLowerCase()
    const was = shown(address)
    const room = v.channel === CALL_CHANNEL ? call : nearby
    if (v.active) room.add(address)
    else room.delete(address)
    const active = shown(address)
    if (active !== was) ctx.send({ kind: 'voiceActivity', address, active })
  })
}

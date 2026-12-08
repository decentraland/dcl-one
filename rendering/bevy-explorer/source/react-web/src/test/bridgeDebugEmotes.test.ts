import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearDebugSlot,
  debugEmotes,
  isDebugEmote,
  ownedInReply,
  placeDebugEmote,
  setDebugEmotes,
  withDebugSlots
} from '../../bridge-scene/src/domains/debugEmotes'

// The bridge's side of `/own_emote` (bridge-scene/src/domains/debugEmotes): which emotes the engine's
// debug tool gave the player, and the wheel slots they take on this client only.

const DANCE = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000ab:0'
const SPIN = 'urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000002:0'
const WAVE = 'urn:decentraland:off-chain:base-emotes:wave'
const CLAP = 'urn:decentraland:off-chain:base-emotes:clap'

beforeEach(() => {
  setDebugEmotes([])
})

describe("the engine's /own_emote reply", () => {
  it('names the owned emotes', () => {
    expect(ownedInReply(JSON.stringify({ emotes: `${DANCE},${SPIN}`, status: '' }))).toEqual([DANCE, SPIN])
    expect(ownedInReply(JSON.stringify({ emotes: '', status: '' }))).toEqual([])
  })

  it('anything else names none', () => {
    expect(ownedInReply('Command not recognized: `/own_emote`.')).toEqual([])
    expect(ownedInReply('null')).toEqual([])
    expect(ownedInReply(JSON.stringify({ emotes: [DANCE] }))).toEqual([])
  })
})

describe('the emotes /own_emote gave the player', () => {
  it('are known by item urn, whatever the case or the token', () => {
    setDebugEmotes([DANCE])
    expect(debugEmotes()).toEqual([DANCE])
    expect(isDebugEmote(`${DANCE}:123`)).toBe(true)
    expect(isDebugEmote(DANCE.replace('ab:0', 'AB:0'))).toBe(true)
    expect(isDebugEmote(SPIN)).toBe(false)
    expect(isDebugEmote('')).toBe(false)
  })
})

describe('the wheel slots of the debug emotes', () => {
  const look = new Map([[WAVE, 0], [CLAP, 1]])

  it("sit over the look's, on this client only", () => {
    setDebugEmotes([DANCE])
    placeDebugEmote(1, DANCE)
    expect(withDebugSlots(look)).toEqual(new Map([[WAVE, 0], [DANCE, 1]]))
    expect(look).toEqual(new Map([[WAVE, 0], [CLAP, 1]]))
  })

  it('an emote moved to another slot leaves the one it was in', () => {
    setDebugEmotes([DANCE])
    placeDebugEmote(1, DANCE)
    placeDebugEmote(4, DANCE)
    expect(withDebugSlots(look)).toEqual(new Map([[WAVE, 0], [CLAP, 1], [DANCE, 4]]))
  })

  it("a cleared slot shows the look's emote again", () => {
    setDebugEmotes([DANCE])
    placeDebugEmote(1, DANCE)
    expect(clearDebugSlot(1)).toBe(true)
    expect(clearDebugSlot(1)).toBe(false)
    expect(withDebugSlots(look)).toEqual(look)
  })

  it('an emote given up frees its slot', () => {
    setDebugEmotes([DANCE, SPIN])
    placeDebugEmote(0, DANCE)
    placeDebugEmote(1, SPIN)
    setDebugEmotes([SPIN])
    expect(withDebugSlots(look)).toEqual(new Map([[WAVE, 0], [SPIN, 1]]))
  })
})

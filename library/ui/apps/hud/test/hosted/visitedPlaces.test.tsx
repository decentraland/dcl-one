// DOMAIN: what the session keeps of the scene reports: the visits Jump Back In lists, the place
// Donate names and the community stream of the place.
import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActiveCommunityVoiceChat, SceneInfoMessage } from '@explorer-core/engine/protocol'
import { getPref, PREF, setPref } from '@explorer-core/lib/prefs'
import { enterAsGuest, renderSession } from '../harness'

const visits = (): string[] => JSON.parse(getPref(PREF.lobbyRecents) ?? '[]') as string[]
const scene = (over: Partial<SceneInfoMessage>): SceneInfoMessage => ({ kind: 'sceneInfo', title: 'Scene', parcel: { x: 1, y: 2 }, scene: 'bafyscene', genesis: false, preview: false, ...over })
const address = (world: string): string => `https://worlds.example/worlds-content-server/world/${world}`

describe('the places a player visits', () => {
  let asked: string[]
  beforeEach(() => {
    setPref(PREF.lobbyRecents, '[]')
    asked = []
    // the places service: a World answers by its full name, a parcel by its place
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input instanceof Request ? input.url : input), 'https://node.example')
      const name = url.pathname.endsWith('/worlds') ? url.searchParams.get('names') : null
      const at = url.pathname.endsWith('/places') ? url.searchParams.get('positions') : null
      if (name != null) asked.push(name)
      const id = name?.endsWith('.eth') ? name : at != null ? `place-${at}` : null
      return new Response(JSON.stringify({ ok: true, total: id ? 1 : 0, data: id ? [{ id, title: id }] : [] }))
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('are kept newest first, Worlds whose realm goes by a short name included', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit(scene({ realm: 'arca', baseUrl: address('arca.dcl.eth') })))
    await vi.waitFor(() => expect(visits()).toEqual(['arca.dcl.eth']))
    act(() => h.driver.emit(scene({ realm: 'main', baseUrl: 'https://realm.example/content/', genesis: true })))
    await vi.waitFor(() => expect(visits()).toEqual(['place-1,2', 'arca.dcl.eth']))
    // a worlds server that keeps the full name, and an older bridge that sends no address
    act(() => h.driver.emit(scene({ realm: 'boedo.dcl.eth' })))
    await vi.waitFor(() => expect(visits()).toEqual(['boedo.dcl.eth', 'place-1,2', 'arca.dcl.eth']))
    act(() => h.driver.emit(scene({ realm: 'arca', baseUrl: address('arca.dcl.eth') })))
    await vi.waitFor(() => expect(visits()).toEqual(['arca.dcl.eth', 'boedo.dcl.eth', 'place-1,2']))
  })

  it('are none of a preview or a realm that is no World', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit(scene({ realm: 'arca', baseUrl: address('arca.dcl.eth'), preview: true })))
    act(() => h.driver.emit(scene({ realm: 'http://127.0.0.1:8000', baseUrl: 'http://127.0.0.1:8000' })))
    act(() => h.driver.emit(scene({ realm: 'mana', baseUrl: address('mana.dcl.eth') })))
    await vi.waitFor(() => expect(visits()).toEqual(['mana.dcl.eth']))
    expect(asked).toEqual(['mana.dcl.eth'])
  })

  it('give Donate the World by its full name', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit(scene({ realm: 'arca', baseUrl: address('arca.dcl.eth') })))
    expect(h.session().minimap.donatePlace).toEqual({ world: 'arca.dcl.eth', parcel: { x: 1, y: 2 } })
  })
  it('match a community stream to the World by its full name, never by a Genesis City parcel', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    const chat = (communityId: string, positions: string[], worlds: string[]): ActiveCommunityVoiceChat => ({ communityId, communityName: communityId, isMember: true, positions, worlds, participantCount: 1, moderatorCount: 1 })
    act(() => h.driver.emit({ kind: 'activeCommunityVoiceChats', chats: [chat('city', ['1,2'], []), chat('world', [], ['arca.dcl.eth'])] }))
    act(() => h.driver.emit(scene({ realm: 'arca', baseUrl: address('arca.dcl.eth') })))
    expect(h.session().voiceChat.scene?.communityId).toBe('world')
  })
})

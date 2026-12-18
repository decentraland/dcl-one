import { describe, it, expect } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import type { EngineSession } from '../../features/session/useEngineSession'
import { enterAsGuest, renderSession, type Harness } from '../harness'

// The chat closes only from its own controls (its close button, the sidebar icon, the ChatPanel
// key). Opening and closing any other panel leaves it open; App hides it under the panels that
// cover its dock and shows it again when they close.

async function inWorldWithChat(): Promise<Harness> {
  const h = renderSession()
  await enterAsGuest(h)
  h.driver.emit({ kind: 'chatVisibility', open: true })
  expect(h.session().chat.open).toBe(true)
  return h
}

/** The panels' own toggles, each opened and then closed again by a second press. */
const PANELS: [string, (s: EngineSession) => void][] = [
  ['Notifications', (s) => s.notifications.toggle()],
  ['Emotes', (s) => s.emotes.toggle()],
  ['Profile', (s) => s.profile.toggle()],
  ['Friends', (s) => s.friends.toggle()],
  ['Settings', (s) => s.settings.toggle()],
  ['Backpack', (s) => s.backpack.toggle()],
  ['Map', (s) => s.map.toggle()],
  ['Communities', (s) => s.communities.toggle()],
  ['Gallery', (s) => s.gallery.toggle()],
  ['Lobby', (s) => s.lobbyPage.toggle()]
]

describe('the chat stays open while other panels open and close', () => {
  it.each(PANELS)('%s', async (_name, toggle) => {
    const h = await inWorldWithChat()
    act(() => toggle(h.session()))
    expect(h.session().chat.open).toBe(true)
    act(() => toggle(h.session()))
    expect(h.session().chat.open).toBe(true)
  })

  it('switching from one panel to another', async () => {
    const h = await inWorldWithChat()
    act(() => h.session().notifications.toggle())
    act(() => h.session().settings.toggle())
    act(() => h.session().friends.toggle())
    expect(h.session().friends.open).toBe(true)
    expect(h.session().chat.open).toBe(true)
  })

  it('closing every panel at once', async () => {
    const h = await inWorldWithChat()
    act(() => h.session().map.toggle())
    act(() => h.session().closeAllPanels())
    expect(h.session().map.open).toBe(false)
    expect(h.session().chat.open).toBe(true)
  })

  it('the chat toggle still closes a shown chat and opens it again', async () => {
    const h = await inWorldWithChat()
    act(() => h.session().chat.toggle())
    expect(h.session().chat.open).toBe(false)
    act(() => h.session().chat.toggle())
    expect(h.session().chat.open).toBe(true)
  })

  it('the chat toggle over a full-screen page closes the page and keeps the chat open', async () => {
    const h = await inWorldWithChat()
    act(() => h.session().settings.toggle())
    act(() => h.session().chat.toggle())
    expect(h.session().settings.open).toBe(false)
    expect(h.session().chat.open).toBe(true)
  })

  it('a closed chat stays closed while panels open and close', async () => {
    const h = await inWorldWithChat()
    act(() => h.session().chat.toggle())
    act(() => h.session().notifications.toggle())
    act(() => h.session().notifications.toggle())
    expect(h.session().chat.open).toBe(false)
  })
})

describe('the chat on entering the world', () => {
  it('shows with its messages on joining, with no word from the engine', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    expect(h.session().chat.open).toBe(true)
  })

  it('shows on joining even if it was closed before the world', async () => {
    const h = renderSession()
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    act(() => h.session().chat.toggle())
    expect(h.session().chat.open).toBe(false)
    await enterAsGuest(h)
    expect(h.session().chat.open).toBe(true)
  })

  it('a later playerReady (a realm change) leaves a chat the player closed closed', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().chat.toggle())
    act(() => h.driver.emit({ kind: 'event', name: 'playerReady' }))
    expect(h.session().chat.open).toBe(false)
  })
})

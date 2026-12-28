import { describe, it, expect, afterEach, vi } from 'vitest'
import { flushSync } from 'react-dom'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Chat } from '../../features/chat/Chat'
import { openProfileCard } from '../../features/profileCard/ProfileCard'
import { SessionProvider } from '../../features/session/SessionContext'
import { useEngineSession, type EngineSession } from '../../features/session/useEngineSession'
import { PopupHost, resetPopups } from '../../design'
import { FakeDriver, enterAsGuest } from '../harness'

const BOB = '0x2b6d2d8cd70b5e9548e87f871d4642e0d6387cd7'

afterEach(() => resetPopups())

async function renderHud(): Promise<{ session: () => EngineSession; driver: FakeDriver }> {
  const driver = new FakeDriver()
  let current: EngineSession | null = null
  function Hud(): React.JSX.Element {
    const session = useEngineSession(() => driver, {})
    current = session
    return (
      <SessionProvider value={session}>
        <Chat chat={session.chat} />
        <PopupHost />
      </SessionProvider>
    )
  }
  render(<Hud />)
  const session = (): EngineSession => current as EngineSession
  await enterAsGuest({ driver, session })
  return { session, driver }
}

describe('opening a conversation focuses the chat input', () => {
  it("Chat on a user's card, with the chat already open", async () => {
    const { session } = await renderHud()
    expect(session().chat.open).toBe(true)
    expect(screen.getByRole('textbox')).not.toHaveFocus()
    act(() => void openProfileCard(BOB, 10, 10))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Chat' }))
    expect(session().chat.channel).toBe(BOB)
    expect(screen.getByPlaceholderText('Write a message')).toHaveFocus()
  })

  it('a second conversation opened while the chat stays open', async () => {
    const { session } = await renderHud()
    act(() => session().chat.openConversation(BOB))
    const input = screen.getByRole('textbox')
    expect(input).toHaveFocus()
    act(() => input.blur())
    act(() => session().chat.openConversation(BOB))
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it('a community chat opened while the chat stays open', async () => {
    const { session } = await renderHud()
    act(() => session().chat.openCommunity({ id: 'c1', name: 'Foundation', thumbnail: '', role: 'member' }))
    expect(session().chat.channel).toBe('community:c1')
    expect(screen.getByRole('textbox')).toHaveFocus()
  })
})

describe('chat drafts', () => {
  async function openCommunityChat() {
    const { session, driver } = await renderHud()
    const user = userEvent.setup()
    const team = { id: 'c1', name: 'Builders', thumbnail: '', role: 'member' as const }
    driver.emit({ kind: 'communityChannels', communities: [team] })
    await act(async () => session().chat.openCommunity(team))
    driver.emit({ kind: 'dmUserState', address: 'community:c1', state: 'connected', online: true })
    const input = screen.getByRole('textbox')
    expect(input).toHaveFocus()
    // Commit the switch, including the blur, before the next key or frame.
    function leave(event: 'removal' | 'refresh'): void {
      act(() => flushSync(() => {
        driver.emit(event === 'removal' ? { kind: 'communityChannelRemoved', id: team.id } : { kind: 'communityChannels', communities: [] })
      }))
    }
    return { session, driver, user, input, leave }
  }

  it.each(['removal', 'refresh'] as const)('keeps a community draft out of Nearby after a membership %s', async (event) => {
    const { session, driver, user, input, leave } = await openCommunityChat()
    await user.keyboard('members only')
    expect(input).toHaveFocus()
    expect(input).toHaveValue('members only')

    leave(event)
    expect(session().chat.channel).toBe('Nearby')
    expect(input).not.toHaveFocus()
    await user.keyboard('{Enter}')
    expect(driver.sentOf('sendChat')).toEqual([])
    expect(input).toHaveValue('')
    // The engine may relay the unfocused Enter as the Chat action.
    await act(async () => driver.emit({ kind: 'focusChat' }))
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    expect(screen.getByText('Nearby')).toBeVisible()
    expect(driver.sentOf('sendChat')).toEqual([])
    await user.keyboard('hello nearby{Enter}')
    expect(driver.sentOf('sendChat')).toEqual([{ kind: 'sendChat', channel: 'Nearby', message: 'hello nearby' }])
  })

  it('clears text committed during blur before Nearby receives focus', async () => {
    const { driver, user, input, leave } = await openCommunityChat()
    await user.keyboard('draft')
    // Model a composition committing one final input event during blur.
    input.addEventListener('blur', () => fireEvent.input(input, { target: { value: 'final draft' } }), { once: true })
    leave('removal')
    await act(async () => driver.emit({ kind: 'focusChat' }))
    expect(input).toHaveValue('')
    await user.keyboard('{Enter}')
    expect(driver.sentOf('sendChat')).toEqual([])
  })

  it('dismisses an unaccepted suggestion when falling back to Nearby', async () => {
    const { driver, user, input, leave } = await openCommunityChat()
    await user.keyboard(':smile')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    leave('removal')
    await act(async () => driver.emit({ kind: 'focusChat' }))
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(input).toHaveValue('')
    expect(driver.sentOf('sendChat')).toEqual([])
  })

  it('closes the emoji picker when falling back to Nearby', async () => {
    const { driver, user, leave } = await openCommunityChat()
    await user.click(screen.getByRole('button', { name: 'Emoji' }))
    expect(screen.getByRole('dialog', { name: 'Emoji picker' })).toBeInTheDocument()
    leave('removal')
    await act(async () => driver.emit({ kind: 'focusChat' }))
    expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).not.toBeInTheDocument()
  })

  it('ignores a pending emoji insertion when the community disappears before the next frame', async () => {
    const { driver, user, input, leave } = await openCommunityChat()
    await user.keyboard(':smile')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    const pending: FrameRequestCallback[] = []
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => pending.push(callback))
    try {
      await user.keyboard('{Enter}')
      expect(input).not.toHaveValue(':smile')
      expect(input).not.toHaveValue('')
      leave('removal')
      expect(input).not.toHaveFocus()
      act(() => pending.forEach((callback) => callback(performance.now())))
      expect(input).not.toHaveFocus()
      expect(input).toHaveValue('')
      expect(driver.sentOf('sendChat')).toEqual([])
    } finally {
      frames.mockRestore()
    }
  })

  it('keeps the draft when refocusing the same DM and clears it when opening another', async () => {
    const { session, driver } = await renderHud()
    const user = userEvent.setup()
    const open = (address: string): void => {
      act(() => session().chat.openConversation(address))
      act(() => driver.emit({ kind: 'dmUserState', address, state: 'connected', online: true }))
    }
    open(BOB)
    await user.type(screen.getByRole('textbox'), 'for Bob')
    open(BOB)
    expect(screen.getByRole('textbox')).toHaveValue('for Bob')
    open('0x3333333333333333333333333333333333333333')
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(driver.sentOf('sendChat')).toEqual([])
    expect(screen.getByRole('textbox')).toHaveValue('')
  })
})

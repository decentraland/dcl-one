import { describe, it, expect } from 'vitest'
import { act } from '@testing-library/react'
import { MAX_MESSAGE_REACTIONS } from '@explorer-core/engine/generated'
import { renderSession, enterAsGuest } from '../harness'

// DOMAIN: chat — send Nearby messages, receive relayed chat, nearby members roster.
describe('chat domain', () => {
  it('send posts a Nearby sendChat message', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().chat.send('hello world'))
    expect(h.driver.last('sendChat')).toEqual({
      kind: 'sendChat',
      message: 'hello world',
      channel: 'Nearby'
    })
  })

  it('send trims and ignores blank messages', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().chat.send('   '))
    expect(h.driver.sentOf('sendChat')).toHaveLength(0)
    act(() => h.session().chat.send('  hi  '))
    expect(h.driver.last('sendChat')?.message).toBe('hi')
  })

  it('never runs /spawn or /kill on the engine console: a spawn can start a privileged scene', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().chat.send('/spawn https://example.com/scene true'))
    act(() => h.session().chat.send('/kill https://example.com/scene'))
    expect(h.driver.sentOf('consoleCommand')).toEqual([])
    expect(h.driver.sentOf('sendChat')).toEqual([])
  })

  it('runs a typed command as the whole line on the engine console and shows its reply', async () => {
    const w = window as Window & { engine_console_command?: (line: string) => Promise<string> }
    const lines: string[] = []
    w.engine_console_command = async (line) => {
      lines.push(line)
      return 'time set'
    }
    try {
      const h = renderSession()
      await enterAsGuest(h)
      await act(async () => h.session().chat.send(`/time 12 "a  b" it's`))
      expect(lines).toEqual([`/time 12 "a  b" it's`])
      expect(h.driver.sentOf('consoleCommand')).toEqual([])
      expect(h.session().chat.messages.at(-1)).toMatchObject({ sender: '', message: 'time set' })
    } finally {
      delete w.engine_console_command
    }
  })

  it.each(['Nearby', '0x2b6d2d8cd70b5e9548e87f871d4642e0d6387cd7'])('a message on %s holds a limited number of different emoji: a new one is dropped until one is gone', async (channel) => {
    const h = renderSession()
    await enterAsGuest(h)
    const [ana, bob] = ['0xa1', '0xb0b']
    const messageId = `${ana}:1`
    act(() => h.driver.emit({ kind: 'chat', chat: { sender: ana, message: 'gm', channel, messageId } }))
    if (channel !== 'Nearby') {
      act(() => h.session().chat.select(channel))
      act(() => h.driver.emit({ kind: 'dmHistory', address: channel, entries: [{ from: ana, message: 'gm', receivedAt: 1000, messageId, reactions: [] }] }))
    }
    const react = (emoji: string, from: string, remove = false): void =>
      act(() => h.driver.emit({ kind: 'chatReaction', reaction: { channel, messageId, emoji, from, remove } }))
    const held = () => h.session().chat.messages.find((l) => l.messageId === messageId)?.reactions ?? []
    for (let n = 0; n < MAX_MESSAGE_REACTIONS; n++) react(`e${n}`, ana)
    react('late', bob)
    expect(held().map((r) => r.emoji)).toEqual(Array.from({ length: MAX_MESSAGE_REACTIONS }, (_, n) => `e${n}`))
    // one it has can still be joined
    react('e0', bob)
    expect(held()[0].from).toEqual([ana, bob])
    react('e1', ana, true)
    react('next', bob)
    expect(held()).toHaveLength(MAX_MESSAGE_REACTIONS)
    expect(held().at(-1)).toEqual({ emoji: 'next', from: [bob] })
  })

  it('relayed chat messages append to the log', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'chat', chat: { sender: '0xabc', message: 'gm', channel: 'Nearby', messageId: '' } })
    const msgs = h.session().chat.messages
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toMatchObject({ sender: '', message: 'Type /help for available commands.' })
    expect(msgs[1]).toMatchObject({ sender: '0xabc', message: 'gm', channel: 'Nearby' })
  })

  it('members stream updates the nearby roster', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'members', members: [{ address: '0x1', name: 'Alice' }] })
    expect(h.session().chat.members).toEqual([{ address: '0x1', name: 'Alice' }])
  })
})

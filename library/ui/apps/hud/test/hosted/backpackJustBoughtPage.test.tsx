import { describe, expect, it, vi } from 'vitest'
import { useCallback, useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import type { JustBought } from '../../features/backpack/boughtRefresh'
import type { Emote, Wearable } from '@explorer-core/engine/protocol'
import type { BackpackState, EmotesState } from '../../features/session/useEngineSession'
import { SessionProvider } from '../../features/session/SessionContext'
import { fakeProfileState, fakeSession } from '../harness'

// An item bought here shows in the Backpack before the server lists it: first, marked as just bought, with nothing to
// equip, and gives way to the server's card, still selected, once listed.
const HAT = `0x${'c3'.repeat(20)}`
const BOW = `0x${'d4'.repeat(20)}`
const HAT_URN = `urn:decentraland:amoy:collections-v2:${HAT}:7`
const BOW_URN = `urn:decentraland:amoy:collections-v2:${BOW}:0`
const hatBought: JustBought = { key: `${HAT}:7`, count: 1, at: 0, item: { urn: HAT_URN, name: 'Top Hat', category: 'hat', rarity: 'rare', smart: false } }
const bowBought: JustBought = { key: `${BOW}:0`, count: 1, at: 0, item: { urn: BOW_URN, name: 'Bow', category: 'emote', rarity: 'epic', smart: false } }

const wearable = (n: number, over: Partial<Wearable> = {}): Wearable => ({ urn: `urn:item:${n}`, name: `Item ${n}`, rarity: 'common', category: 'upper_body', equipped: false, ...over })
const WAVE: Emote = { slot: 1, urn: 'urn:wave', name: 'Wave' }

function renderBackpack(over: Partial<BackpackState>, emoteList: Emote[] = [WAVE], tab: 'wearables' | 'emotes' = 'wearables') {
  const backpack: BackpackState = { ...fakeSession().backpack, open: true, list: [], total: 0, equip: vi.fn(), preview: vi.fn(), query: vi.fn(), ...over }
  const emotes: EmotesState = { ...fakeSession().emotes, list: emoteList, equip: vi.fn() }
  const page = (b: BackpackState, e: EmotesState) => (
    <SessionProvider value={fakeSession()}>
      <BackpackPage backpack={b} emotes={e} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} initialTab={tab} />
    </SessionProvider>
  )
  const view = render(page(backpack, emotes))
  return {
    backpack,
    emotes,
    rerender: (b: Partial<BackpackState>, e: Partial<EmotesState> = {}) => view.rerender(page({ ...backpack, ...b }, { ...emotes, ...e }))
  }
}

const grid = () => screen.getByRole('region', { name: 'Catalog' })
const cardNames = () => within(grid()).getAllByRole('button').filter((b) => b.hasAttribute('aria-pressed') && b.hasAttribute('aria-label')).map((b) => b.getAttribute('aria-label'))
const details = () => screen.getByRole('complementary', { name: 'Item details' })
/** A card's EQUIP: 'ready', 'busy' (a card bought here, waiting for the server's list: shown, not pressable) or 'none'. */
const equipOf = (card: HTMLElement): 'ready' | 'busy' | 'none' => {
  const label = within(card).queryByText('EQUIP')
  if (label == null) return 'none'
  return (label.closest('[role="button"]') ?? label).getAttribute('aria-busy') === 'true' ? 'busy' : 'ready'
}

describe('the Backpack with a wearable just bought', () => {
  it('shows it first, marked, offering no equip, and a double click equips nothing', async () => {
    const { backpack } = renderBackpack({ list: [wearable(1)], total: 1, justBought: [hatBought] })
    expect(cardNames()).toEqual(['Top Hat', 'Item 1'])
    const card = screen.getByRole('button', { name: 'Top Hat' })
    expect(within(card).getByText('NEW')).toBeInTheDocument()
    expect(equipOf(card)).toBe('busy')
    expect(equipOf(screen.getByRole('button', { name: 'Item 1' }))).toBe('ready')
    await userEvent.dblClick(card)
    expect(backpack.equip).not.toHaveBeenCalled()
    // It can be looked at: the details say its name, and nothing of a description it doesn't know.
    expect(within(details()).getByText('Top Hat')).toBeInTheDocument()
    expect(within(details()).queryByText('DESCRIPTION')).toBeNull()
    expect(within(details()).queryByRole('button', { name: /equip/i })).toBeNull()
  })

  it('gives way to the server card once listed: Equip appears, the details stay and the card stays selected', async () => {
    const { rerender } = renderBackpack({ list: [wearable(1)], total: 1, justBought: [hatBought] })
    await userEvent.click(screen.getByRole('button', { name: 'Top Hat' }))
    rerender({ list: [wearable(9, { urn: `${HAT_URN}:42`, name: 'Top Hat', category: 'hat', rarity: 'rare' }), wearable(1)], total: 2, justBought: [] })
    expect(cardNames()).toEqual(['Top Hat', 'Item 1'])
    const card = screen.getByRole('button', { name: 'Top Hat' })
    expect(card).toHaveAttribute('aria-pressed', 'true')
    expect(equipOf(card)).toBe('ready')
    expect(within(card).queryByText('NEW')).toBeNull()
    expect(within(details()).getByText('Top Hat')).toBeInTheDocument()
  })

  it('takes the place of the last card of a full first page, and is on no other page', () => {
    const list = Array.from({ length: 16 }, (_, i) => wearable(i + 1))
    const { rerender } = renderBackpack({ list, total: 20, justBought: [hatBought] })
    expect(cardNames()).toHaveLength(16)
    expect(cardNames()[0]).toBe('Top Hat')
    expect(cardNames()).not.toContain('Item 16')
    // The page count stays the server's: 20 items, two pages.
    expect(screen.getByRole('button', { name: '2' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '3' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    rerender({ list: list.slice(0, 4), total: 20, justBought: [hatBought] })
    expect(cardNames()).not.toContain('Top Hat')
  })

  it('shows every item bought, past the page, and the grid scrolls to them', () => {
    const many: JustBought[] = Array.from({ length: 17 }, (_, i) => {
      const contract = `0x${(i + 16).toString(16).padStart(2, '0').repeat(20)}`
      return { key: `${contract}:0`, count: 1, at: 0, item: { urn: `urn:decentraland:amoy:collections-v2:${contract}:0`, name: `Bought ${i + 1}`, category: 'hat', rarity: 'rare', smart: false } }
    })
    renderBackpack({ list: [], total: 0, justBought: many })
    expect(cardNames()).toEqual(many.map((b) => b.item!.name))
    expect(within(grid()).getByRole('button', { name: 'Bought 17' }).parentElement!.className).toMatch(/gridScroll/)
  })

  it('keeps a selected item that the server lists last on a full page while another one waits, with Equip there and not on the other', async () => {
    const A = `0x${'a5'.repeat(20)}`
    const aBought: JustBought = { key: `${A}:3`, count: 1, at: 0, item: { urn: `urn:decentraland:amoy:collections-v2:${A}:3`, name: 'Scarf', category: 'neck', rarity: 'epic', smart: false } }
    const list = Array.from({ length: 16 }, (_, i) => wearable(i + 1))
    const { rerender } = renderBackpack({ list, total: 30, justBought: [aBought, hatBought] })
    await userEvent.click(screen.getByRole('button', { name: 'Scarf' }))
    // The server lists the scarf as its page's last card; the hat still waits.
    const listed = [...list.slice(0, 15), wearable(99, { urn: `urn:decentraland:amoy:collections-v2:${A}:3:7`, name: 'Scarf', category: 'neck', rarity: 'epic' })]
    rerender({ list: listed, total: 31, justBought: [hatBought] })
    expect(cardNames()).toContain('Scarf')
    expect(cardNames()).toContain('Top Hat')
    expect(cardNames()).toHaveLength(16)
    const scarf = screen.getByRole('button', { name: 'Scarf' })
    expect(scarf).toHaveAttribute('aria-pressed', 'true')
    expect(equipOf(scarf)).toBe('ready')
    expect(equipOf(screen.getByRole('button', { name: 'Top Hat' }))).toBe('busy')
  })

  it('shows only under the filters it meets', async () => {
    renderBackpack({ list: [wearable(1)], total: 1, justBought: [hatBought] })
    fireEvent.click(screen.getByRole('button', { name: 'Feet' }))
    expect(cardNames()).toEqual(['Item 1'])
    fireEvent.click(screen.getByRole('button', { name: 'Hat' }))
    expect(cardNames()).toEqual(['Top Hat', 'Item 1'])
    // A search its name doesn't hold, once the box waits out its pause.
    await userEvent.type(screen.getByPlaceholderText('Search'), 'scarf')
    await waitFor(() => expect(cardNames()).toEqual(['Item 1']))
  })

  it('shows in an empty list in place of the empty state', () => {
    renderBackpack({ list: [], total: 0, justBought: [hatBought] })
    expect(cardNames()).toEqual(['Top Hat'])
    expect(screen.queryByText('No items in this category')).toBeNull()
  })

  it('draws no second card for an item the page already shows: that card is marked NEW beside its count until the server counts the copies bought', () => {
    const owned = wearable(9, { urn: `${HAT_URN}:42`, name: 'Top Hat', category: 'hat' })
    const { rerender } = renderBackpack({ list: [owned], total: 1, justBought: [{ ...hatBought, count: 2 }] })
    expect(cardNames()).toEqual(['Top Hat'])
    const card = screen.getByRole('button', { name: 'Top Hat' })
    expect(within(card).getByText('NEW')).toBeInTheDocument()
    expect(equipOf(card)).toBe('ready')
    rerender({ list: [{ ...owned, amount: 2 }], justBought: [{ ...hatBought, count: 3 }] })
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('x2')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('NEW')).toBeInTheDocument()
    rerender({ list: [{ ...owned, amount: 3 }], justBought: [] })
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('x3')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).queryByText('NEW')).toBeNull()
  })

  it('shows two copies bought in one cart as one card with its count, marked NEW too', () => {
    renderBackpack({ list: [], total: 0, justBought: [{ ...hatBought, count: 2 }] })
    expect(cardNames()).toEqual(['Top Hat'])
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('x2')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('NEW')).toBeInTheDocument()
  })

  it('leaves nothing selected once dropped unlisted', async () => {
    const { rerender } = renderBackpack({ list: [wearable(1)], total: 1, justBought: [hatBought] })
    await userEvent.click(screen.getByRole('button', { name: 'Top Hat' }))
    rerender({ justBought: [] })
    expect(cardNames()).toEqual(['Item 1'])
    expect(screen.getByText('No item selected')).toBeInTheDocument()
  })
})

describe('the Backpack with an emote just bought', () => {
  it('shows it first, offering no equip; neither a double click nor a numeral key puts it in the wheel', async () => {
    const { emotes } = renderBackpack({ justBought: [bowBought] }, [WAVE], 'emotes')
    expect(screen.getAllByRole('button', { pressed: false }).map((b) => b.getAttribute('aria-label')).filter((n) => n === 'Bow' || n === 'Wave')).toEqual(['Bow', 'Wave'])
    const card = screen.getByRole('button', { name: 'Bow' })
    expect(within(card).getByText('NEW')).toBeInTheDocument()
    expect(equipOf(card)).toBe('busy')
    await userEvent.dblClick(card)
    fireEvent.mouseEnter(card)
    fireEvent.keyDown(window, { key: '3' })
    expect(emotes.equip).not.toHaveBeenCalled()
  })

  it('gives way to the server card once listed: Equip appears and it stays selected', async () => {
    const { rerender } = renderBackpack({ justBought: [bowBought] }, [WAVE], 'emotes')
    await userEvent.click(screen.getByRole('button', { name: 'Bow' }))
    rerender({ justBought: [] }, { list: [WAVE, { urn: `${BOW_URN}:5`, name: 'Bow', rarity: 'epic' }] })
    const card = screen.getByRole('button', { name: 'Bow' })
    expect(card).toHaveAttribute('aria-pressed', 'true')
    expect(equipOf(card)).toBe('ready')
    expect(within(details()).getByText('Bow')).toBeInTheDocument()
  })
})

describe('NEW for a day after the newest copy came', () => {
  const now = () => Math.floor(Date.now() / 1000)
  const HOUR = 3600
  const marked = (name: string) => within(screen.getByRole('button', { name })).queryByText('NEW') != null

  it.each([
    ['23 hours ago', -23 * HOUR, true],
    ['25 hours ago', -25 * HOUR, false],
    ['a few seconds ahead of this clock', 30, true],
    ['five minutes ahead of this clock', 5 * 60, false],
    ['at zero', null, false],
    ['with no date', undefined, false]
  ])('a wearable whose newest copy came %s is %s', (_when, offset, isNew) => {
    const lastAcquiredAt = offset === undefined ? undefined : offset === null ? 0 : now() + offset
    renderBackpack({ list: [wearable(1, lastAcquiredAt === undefined ? {} : { lastAcquiredAt })], total: 1 })
    expect(marked('Item 1')).toBe(isNew)
  })

  it('never marks a body shape, however recent', () => {
    renderBackpack({ list: [wearable(1, { name: 'Body', category: 'body_shape', lastAcquiredAt: now() - HOUR })], total: 1 })
    expect(marked('Body')).toBe(false)
  })

  it('marks an emote that came within the day, not an older one', () => {
    renderBackpack({}, [WAVE, { urn: 'urn:bow:1', name: 'Bow', rarity: 'epic', lastAcquiredAt: now() - HOUR }, { urn: 'urn:old:1', name: 'Old', rarity: 'epic', lastAcquiredAt: now() - 2 * 24 * HOUR }], 'emotes')
    expect(marked('Bow')).toBe(true)
    expect(marked('Old')).toBe(false)
    expect(marked('Wave')).toBe(false)
  })

  it('keeps NEW, with no blink, when the card bought here becomes the server\'s', () => {
    const { rerender } = renderBackpack({ list: [wearable(1)], total: 1, justBought: [hatBought] })
    expect(marked('Top Hat')).toBe(true)
    const listed = wearable(9, { urn: `${HAT_URN}:42`, name: 'Top Hat', category: 'hat', rarity: 'rare', lastAcquiredAt: now() - 5 })
    // The render where the server lists it, while the purchase is still waited for, then the one after it is let go.
    rerender({ list: [listed, wearable(1)], total: 2, justBought: [hatBought] })
    expect(marked('Top Hat')).toBe(true)
    rerender({ list: [listed, wearable(1)], total: 2, justBought: [] })
    expect(marked('Top Hat')).toBe(true)
    expect(equipOf(screen.getByRole('button', { name: 'Top Hat' }))).toBe('ready')
  })
})

describe('the Backpack with something just bought, under another sort', () => {
  const sortBy = (label: string): void => {
    if (screen.queryByRole('menuitemradio', { name: label }) == null) fireEvent.click(screen.getByRole('button', { name: /Filter & Sort/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: label }))
  }

  it('draws nothing bought here and keeps the server page whole; back to Newest it is first again', () => {
    const list = Array.from({ length: 16 }, (_, i) => wearable(i + 1))
    renderBackpack({ list, total: 20, justBought: [hatBought] })
    sortBy('Name A-Z')
    expect(cardNames()).toEqual(list.map((w) => w.name))
    sortBy('Newest')
    expect(cardNames()[0]).toBe('Top Hat')
    expect(cardNames()).toHaveLength(16)
  })

  it('buy, change the sort, the item listed on page 2: every owned item shows once, and the card with no Equip goes, its selection too', async () => {
    const page1 = Array.from({ length: 16 }, (_, i) => wearable(i + 1))
    const { rerender } = renderBackpack({ list: page1, total: 16, justBought: [hatBought] })
    await userEvent.click(screen.getByRole('button', { name: 'Top Hat' }))
    expect(within(details()).getByText('Top Hat')).toBeInTheDocument()
    sortBy('Name A-Z')
    // The server lists it on page 2 of this sort; the Backpack, reading page 1, still waits for it.
    rerender({ list: page1, total: 17, justBought: [hatBought] })
    expect(cardNames()).toEqual(page1.map((w) => w.name))
    expect(screen.getByText('No item selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '2' }))
    const hat = wearable(99, { urn: `${HAT_URN}:42`, name: 'Top Hat', category: 'hat', rarity: 'rare' })
    rerender({ list: [hat], total: 17, justBought: [hatBought] })
    expect(cardNames()).toEqual(['Top Hat'])
    expect(equipOf(screen.getByRole('button', { name: 'Top Hat' }))).toBe('ready')
  })

  it('leaves nothing selected when a selected wearable bought here stops being drawn: another category, another page', async () => {
    const list = Array.from({ length: 16 }, (_, i) => wearable(i + 1))
    const { rerender } = renderBackpack({ list, total: 20, justBought: [hatBought] })
    await userEvent.click(screen.getByRole('button', { name: 'Top Hat' }))
    fireEvent.click(screen.getByRole('button', { name: 'Feet' }))
    expect(screen.getByText('No item selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear Feet' }))
    await userEvent.click(screen.getByRole('button', { name: 'Top Hat' }))
    fireEvent.click(screen.getByRole('button', { name: '2' }))
    rerender({ list: list.slice(0, 4), total: 20, justBought: [hatBought] })
    expect(screen.getByText('No item selected')).toBeInTheDocument()
  })

  it('leaves nothing selected when a search hides a selected emote bought here, and keeps it while the emotes are read again', async () => {
    const { rerender } = renderBackpack({ justBought: [bowBought] }, [WAVE], 'emotes')
    await userEvent.click(screen.getByRole('button', { name: 'Bow' }))
    rerender({}, { loading: true })
    rerender({}, { loading: false })
    expect(within(details()).getByText('Bow')).toBeInTheDocument()
    await userEvent.type(screen.getByPlaceholderText('Search'), 'zz')
    expect(screen.queryByRole('button', { name: 'Bow' })).toBeNull()
    await userEvent.clear(screen.getByPlaceholderText('Search'))
    expect(screen.getByRole('button', { name: 'Bow' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('No item selected')).toBeInTheDocument()
  })

  it('keeps an emote bought here first in its list, read whole and sorted here', () => {
    renderBackpack({ justBought: [bowBought] }, [WAVE, { urn: 'urn:a:1', name: 'Aardvark', rarity: 'epic' }], 'emotes')
    sortBy('Name A-Z')
    expect(screen.getAllByRole('button', { pressed: false }).map((b) => b.getAttribute('aria-label')).filter((n) => n === 'Bow' || n === 'Aardvark' || n === 'Wave')[0]).toBe('Bow')
  })
})

describe('the Backpack with something just bought, when a read is under way or failed', () => {
  it('shows an emote bought here beside the failed read\'s line and Retry when a search leaves out the base emotes', async () => {
    const retry = vi.fn()
    const { rerender } = renderBackpack({ justBought: [bowBought] }, [WAVE], 'emotes')
    rerender({}, { failed: true, retry })
    await userEvent.type(screen.getByPlaceholderText('Search'), 'Bow')
    // The card, marked NEW, not the search's chip.
    expect(screen.getAllByRole('button', { name: 'Bow' }).filter((b) => within(b).queryByText('NEW') != null)).toHaveLength(1)
    expect(screen.getByText("Couldn't load your other emotes")).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalled()
  })

  it('keeps a selected wearable bought here selected across a sort change whose answer lists it', async () => {
    // A session whose page reads as the real one does: asking for a page starts a read, answered later.
    let answer: (over: Partial<BackpackState>) => void = () => {}
    function Session() {
      const [state, setState] = useState<Partial<BackpackState>>({ list: [], total: 0, justBought: [hatBought], loading: false })
      answer = (over) => setState((s) => ({ ...s, ...over, loading: false }))
      const query = useCallback(() => setState((s) => ({ ...s, loading: true })), [])
      const backpack: BackpackState = { ...fakeSession().backpack, open: true, equip: vi.fn(), preview: vi.fn(), ...state, query }
      return (
        <SessionProvider value={fakeSession()}>
          <BackpackPage backpack={backpack} emotes={{ ...fakeSession().emotes, list: [WAVE] }} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />
        </SessionProvider>
      )
    }
    render(<Session />)
    const page1 = Array.from({ length: 4 }, (_, i) => wearable(i + 1))
    act(() => answer({ list: page1, total: 4 }))
    await userEvent.click(screen.getByRole('button', { name: 'Top Hat' }))
    fireEvent.click(screen.getByRole('button', { name: /Filter & Sort/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Name A-Z' }))
    // The server lists the hat in that sort's first page.
    act(() => answer({ list: [...page1, wearable(99, { urn: `${HAT_URN}:42`, name: 'Top Hat', category: 'hat', rarity: 'rare' })], total: 5 }))
    expect(screen.getByRole('button', { name: 'Top Hat' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(details()).getByText('Top Hat')).toBeInTheDocument()
  })
})

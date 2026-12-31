import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

describe('the Backpack with a wearable just bought', () => {
  it('shows it first, marked, offering no equip, and a double click equips nothing', async () => {
    const { backpack } = renderBackpack({ list: [wearable(1)], total: 1, justBought: [hatBought] })
    expect(cardNames()).toEqual(['Top Hat', 'Item 1'])
    const card = screen.getByRole('button', { name: 'Top Hat' })
    expect(within(card).getByText('Just bought')).toBeInTheDocument()
    expect(within(card).queryByText('EQUIP')).toBeNull()
    expect(within(screen.getByRole('button', { name: 'Item 1' })).getByText('EQUIP')).toBeInTheDocument()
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
    expect(within(card).getByText('EQUIP')).toBeInTheDocument()
    expect(within(card).queryByText('Just bought')).toBeNull()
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

  it('draws no second card for an item the page already shows: that card is marked, keeping its count when it has two', () => {
    const owned = wearable(9, { urn: `${HAT_URN}:42`, name: 'Top Hat', category: 'hat' })
    const { rerender } = renderBackpack({ list: [owned], total: 1, justBought: [{ ...hatBought, count: 2 }] })
    expect(cardNames()).toEqual(['Top Hat'])
    const card = screen.getByRole('button', { name: 'Top Hat' })
    expect(within(card).getByText('Just bought')).toBeInTheDocument()
    expect(within(card).getByText('EQUIP')).toBeInTheDocument()
    rerender({ list: [{ ...owned, amount: 2 }], justBought: [{ ...hatBought, count: 3 }] })
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('x2')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).queryByText('Just bought')).toBeNull()
  })

  it('shows two copies bought in one cart as one card with its count', () => {
    renderBackpack({ list: [], total: 0, justBought: [{ ...hatBought, count: 2 }] })
    expect(cardNames()).toEqual(['Top Hat'])
    expect(within(screen.getByRole('button', { name: 'Top Hat' })).getByText('x2')).toBeInTheDocument()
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
    expect(within(card).getByText('Just bought')).toBeInTheDocument()
    expect(within(card).queryByText('EQUIP')).toBeNull()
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
    expect(within(card).getByText('EQUIP')).toBeInTheDocument()
    expect(within(details()).getByText('Bow')).toBeInTheDocument()
  })
})

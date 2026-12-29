import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import type { BackpackState, EmotesState } from '../../features/session/useEngineSession'
import { fakeProfileState, fakeSession } from '../harness'

function renderBackpack(over: Partial<BackpackState> = {}, emotes: Partial<EmotesState> = {}) {
  const s = fakeSession()
  const backpack = { ...s.backpack, open: true, list: [], total: 0, ...over }
  render(<BackpackPage backpack={backpack} emotes={{ ...s.emotes, ...emotes }} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
}

describe('backpack empty and loading states', () => {
  it('an empty category says so and opens the Shop, with no detail panel', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderBackpack()
    fireEvent.click(screen.getByRole('button', { name: 'Hat' }))
    expect(screen.getByText('No items in this category')).toBeInTheDocument()
    expect(screen.getByText('Explore the Shop to find the perfect fit for you.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Explore the Shop' }))
    expect(open).toHaveBeenCalledWith(expect.stringContaining('/shop'), '_blank', 'noopener')
    expect(screen.queryByText('No item selected')).toBeNull()
    open.mockRestore()
  })

  it('an empty search has its own message', async () => {
    renderBackpack()
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'zzqq' } })
    expect(await screen.findByText('No results', {}, { timeout: 2000 })).toBeInTheDocument()
    expect(screen.getByText(/You do not have any wearable that meets this search criteria\./)).toBeInTheDocument()
  })

  it('shows a skeleton tile per slot while a page loads', () => {
    renderBackpack({ loading: true })
    expect(document.querySelectorAll('[aria-busy="true"] > span')).toHaveLength(16)
  })

  it('the catalogue says it is loading while its page is in flight', () => {
    renderBackpack({ loading: true })
    expect(screen.getByRole('region', { name: 'Catalog' })).toHaveAttribute('aria-busy', 'true')
  })

  it('the catalogue says it is loading while the search waits out its debounce, the old page still shown', async () => {
    renderBackpack({ list: [{ urn: 'urn:t', name: 'Blue Shirt', rarity: 'base', category: 'upper_body', equipped: false }], total: 1 })
    const catalog = screen.getByRole('region', { name: 'Catalog' })
    expect(catalog).toHaveAttribute('aria-busy', 'false')
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'Shirt' } })
    expect(catalog).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: 'Blue Shirt' })).toBeInTheDocument()
    await waitFor(() => expect(catalog).toHaveAttribute('aria-busy', 'false'), { timeout: 2000 })
  })
})

describe('backpack wearables that fail to load', () => {
  it('says the wearables could not be loaded and offers Retry, not an empty category', () => {
    const retry = vi.fn()
    renderBackpack({ failed: true, retry })
    expect(screen.getByText("Couldn't load your wearables")).toBeInTheDocument()
    expect(screen.queryByText('No items in this category')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Explore the Shop' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('shows the skeleton, not the error, while Retry is in flight', () => {
    renderBackpack({ failed: true, loading: true })
    expect(screen.queryByText("Couldn't load your wearables")).toBeNull()
    expect(document.querySelectorAll('[aria-busy="true"] > span')).toHaveLength(16)
  })

  it('a category that loaded with no items still says there are none, with no Retry', () => {
    renderBackpack({ failed: false })
    fireEvent.click(screen.getByRole('button', { name: 'Hat' }))
    expect(screen.getByText('No items in this category')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('picking another slot while the page is failing asks for that category', () => {
    const query = vi.fn()
    const retry = vi.fn()
    renderBackpack({ failed: true, query, retry })
    query.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Hat' }))
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'hat', page: 0 }))
    expect(retry).not.toHaveBeenCalled()
  })
})

describe('backpack emotes that fail to load', () => {
  const wave = { urn: 'urn:e', name: 'Wave', rarity: 'base' }

  it('keeps the base ones, says that the others are missing and offers Retry', () => {
    const [retry, equip] = [vi.fn(), vi.fn()]
    renderBackpack({}, { failed: true, list: [wave], retry, equip })
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your other emotes")
    expect(screen.queryByText("Couldn't load your emotes")).toBeNull()
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Wave' }))
    expect(equip).toHaveBeenCalledWith(expect.any(Number), wave.urn)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('with nothing to show, says the emotes could not be loaded and offers Retry', () => {
    const retry = vi.fn()
    renderBackpack({}, { failed: true, list: [], retry })
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(screen.getByText("Couldn't load your emotes")).toBeInTheDocument()
    expect(screen.queryByText('No item selected')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('shows the skeleton while they load', () => {
    renderBackpack({}, { loading: true, list: [wave] })
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(document.querySelectorAll('[aria-busy="true"] > span')).toHaveLength(16)
    expect(screen.queryByRole('button', { name: 'Wave' })).toBeNull()
  })

  it('an empty list has no Retry', () => {
    renderBackpack()
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(screen.getByText('No items in this category')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

describe('backpack saved outfits that fail to load', () => {
  const outfits = () => screen.getByRole('region', { name: 'Saved outfits' })

  it('says the outfits could not be loaded and offers Retry, with no slot to save into', () => {
    const retryOutfits = vi.fn()
    renderBackpack({ outfitsLoaded: false, outfitsFailed: true, retryOutfits })
    fireEvent.click(screen.getByRole('tab', { name: 'Outfits' }))
    expect(within(outfits()).getByText("Couldn't load your outfits")).toBeInTheDocument()
    expect(outfits()).toHaveAttribute('aria-busy', 'false')
    expect(within(outfits()).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retryOutfits).toHaveBeenCalledTimes(1)
  })

  it('asks for the pictures again once Retry asks for the outfits', () => {
    const s = fakeSession()
    const showOutfits = vi.fn()
    const page = (outfitsFailed: boolean) => (
      <BackpackPage backpack={{ ...s.backpack, open: true, outfitsLoaded: false, outfitsFailed, showOutfits }} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />
    )
    const view = render(page(true))
    fireEvent.click(screen.getByRole('tab', { name: 'Outfits' }))
    expect(showOutfits).not.toHaveBeenCalled()
    view.rerender(page(false))
    expect(showOutfits).toHaveBeenLastCalledWith(true)
  })

  it('no saved outfits is not a failure', () => {
    renderBackpack({ outfitsLoaded: true })
    fireEvent.click(screen.getByRole('tab', { name: 'Outfits' }))
    expect(screen.queryByText("Couldn't load your outfits")).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

describe('backpack tabs', () => {
  it('switching tab clears the selected item', () => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, list: [{ urn: 'urn:t', name: 'Blue Shirt', rarity: 'base', category: 'upper_body', equipped: false }], total: 1 }
    // an emote to list: beside an empty emote grid there is no detail panel
    const emotes = { ...s.emotes, list: [{ urn: 'urn:e', name: 'Wave', rarity: 'base' }] }
    render(<BackpackPage backpack={backpack} emotes={emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Blue Shirt' }))
    expect(screen.queryByText('No item selected')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(screen.getByText('No item selected')).toBeInTheDocument()
  })

  it('an emote search shows its term after the slot in the breadcrumb, and clearing it drops the term', async () => {
    const s = fakeSession()
    const emotes = { ...s.emotes, list: [{ urn: 'urn:e', name: 'Wave', rarity: 'base' }, { urn: 'urn:f', name: 'Clap', rarity: 'base' }] }
    render(<BackpackPage backpack={{ ...s.backpack, open: true }} emotes={emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(screen.getByRole('button', { name: /Emote 1$/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'wav' } })
    await screen.findByRole('button', { name: 'wav' })
    expect(screen.getByRole('button', { name: /Emote 1$/ })).toHaveAttribute('aria-pressed', 'false')
    // the term's own clear button in the breadcrumb, named apart from the search field's Clear search
    fireEvent.click(screen.getByRole('button', { name: 'Clear "wav"' }))
    expect(screen.queryByRole('button', { name: 'wav' })).toBeNull()
  })
})

describe('backpack outfits', () => {
  const renderOutfits = (outfitSlots: number, outfitsLoaded = true) => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, outfitSlots, outfitsLoaded }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Outfits' }))
  }

  it('without a NAME, five slots and the NAME banner', () => {
    renderOutfits(5)
    expect(screen.getAllByRole('button', { name: /^Save outfit in slot/ })).toHaveLength(5)
    expect(screen.getByText('Unlock 5 more Outfit slots by getting a NAME!')).toBeInTheDocument()
  })

  it('the NAME banner links World to the post about Worlds, in a new tab', () => {
    renderOutfits(5)
    const link = screen.getByRole('link', { name: 'World' })
    expect(link.getAttribute('href')).toMatch(/\/blog\/about-decentraland\/decentraland-worlds-your-own-virtual-space$/)
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('the slots say they are loading until the saved outfits arrive', () => {
    renderOutfits(5, false)
    expect(screen.getByRole('region', { name: 'Saved outfits' })).toHaveAttribute('aria-busy', 'true')
  })

  it('the slots are ready once the saved outfits arrived', () => {
    renderOutfits(5)
    expect(screen.getByRole('region', { name: 'Saved outfits' })).toHaveAttribute('aria-busy', 'false')
  })

  it('with a NAME, ten slots and no banner', () => {
    renderOutfits(10)
    expect(screen.getAllByRole('button', { name: /^Save outfit in slot/ })).toHaveLength(10)
    expect(screen.queryByText('Unlock 5 more Outfit slots by getting a NAME!')).toBeNull()
  })
})

describe('the saved outfits prompt to save', () => {
  const grey = { color: { r: 0.5, g: 0.5, b: 0.5, a: 1 } }
  const outfit = { bodyShape: '', eyes: grey, hair: grey, skin: grey, wearables: [], forceRender: [] }
  const prompting = () =>
    screen.getAllByRole('button', { name: /^Save outfit in slot/ }).filter((b) => /invite/.test(b.className))

  const renderOutfits = (outfits: { slot: number; outfit: typeof outfit }[]) => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, outfitSlots: 10, outfitsLoaded: true, outfits }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Outfits' }))
  }

  describe('when no slot holds an outfit', () => {
    it('should show the prompt on the first slot only', () => {
      renderOutfits([])
      expect(prompting().map((b) => b.getAttribute('aria-label'))).toEqual(['Save outfit in slot 1'])
    })
  })

  describe('when a slot holds an outfit', () => {
    it('should show the prompt on no slot', () => {
      renderOutfits([{ slot: 2, outfit }])
      expect(prompting()).toEqual([])
    })
  })

  describe('when only a second-row slot holds an outfit', () => {
    it('should show the prompt on no slot', () => {
      renderOutfits([{ slot: 7, outfit }])
      expect(prompting()).toEqual([])
    })
  })
})

describe('backpack section tabs', () => {
  it('Categories and Outfits switch back and forth', () => {
    const s = fakeSession()
    render(<BackpackPage backpack={{ ...s.backpack, open: true }} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Outfits' }))
    expect(screen.getByRole('tab', { name: 'Outfits' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: /categories/i }))
    expect(screen.getByRole('tab', { name: /categories/i })).toHaveAttribute('aria-selected', 'true')
  })
})

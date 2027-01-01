import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as auth from '@explorer-core/features/auth/sso'
import { PlacesBrowser } from '../features/places/PlacesBrowser'
import { clearPlacesCache, type DiscoverPlace } from '@explorer-core/features/places/placesApi'
import { isEditableTarget } from '../lib/bindingLabels'
import { renderSettled } from './harness'
import { dispatchCancelLayer } from '@explorer-core/lib/cancelLayers'

// library/ui does not install the curve library the real signature loads.
vi.mock('@explorer-core/shell/sign', () => ({ personalSign: () => '0x' }))

const place = (id: string, title: string, extra: Partial<DiscoverPlace> = {}): DiscoverPlace => ({
  id,
  title,
  description: '',
  image: `https://img/${id}.png`,
  positions: ['1,1'],
  base_position: '1,1',
  owner: '0xabc',
  ...extra
})

const busy = place('busy', 'Busy Club', { user_count: 5 })
const empty = place('empty', 'Quiet Gallery', { user_count: 0 })
const curated = place('curated', 'Curated World', { world: true, world_name: 'curated.dcl.eth', highlighted: true })
const other = place('other', 'Other Scene')
const junk = place('junk', 'Empty', { image: 'https://api.decentraland.org/v2/map.png' })
const plaza = place('plaza', 'Genesis Plaza', { base_position: '0,0', positions: ['0,0'] })

function servePlaces(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const data = url.includes('positions=0,0') ? [plaza] : [busy, empty, curated, other, junk]
      return Promise.resolve(new Response(JSON.stringify({ ok: true, total: data.length, data })))
    })
  )
}

const requests = (): string[] => vi.mocked(fetch).mock.calls.map(([url]) => String(url))
const section = (name: string): HTMLElement => within(screen.getByRole('group', { name: 'Places sections' })).getByRole('button', { name })
const filters = (): HTMLElement => screen.getByRole('button', { name: /Filter & Sort/ })

/** jsdom has no IntersectionObserver: this one reports the end of the grid in view when a test says so. */
class EndObserver {
  static live = new Set<EndObserver>()
  constructor(private readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(): void { EndObserver.live.add(this) }
  disconnect(): void { EndObserver.live.delete(this) }
  static scrollToEnd(): void { for (const observer of [...EndObserver.live]) observer.report([{ isIntersecting: true }]) }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear() })
beforeEach(clearPlacesCache)

describe('when the Places browser opens', () => {
  beforeEach(servePlaces)

  it('should read the trending places built for this client: like score first, SDK 7 only', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await screen.findByRole('button', { name: /Busy Club/ })
    const read = requests().at(-1)!
    expect(read).toContain('/destinations?')
    expect(read).toContain('order_by=like_score')
    expect(read).toContain('only_sdk7=true')
  })

  it('should be headed Places, with the Explore, Recent, Favorites and My Places sections and Explore current', async () => {
    await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Places' })).toBeInTheDocument()
    const sections = within(screen.getByRole('group', { name: 'Places sections' })).getAllByRole('button')
    expect(sections.map((button) => button.textContent)).toEqual(['Explore', 'Recent', 'Favorites', 'My Places'])
    expect(section('Explore')).toHaveAttribute('aria-current', 'true')
  })

  it('should list the category chips in the product order, All first and no Featured', async () => {
    await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
    const chips = within(screen.getByRole('group', { name: 'Categories' })).getAllByRole('button')
    expect(chips.map((chip) => chip.textContent)).toEqual(['all', 'social', 'game', 'music', 'art', 'fashion', 'sports', 'education', 'business', 'shop'])
    expect(chips[0]).toHaveAttribute('aria-pressed', 'true')
  })

  it('should show every destination once in one grid, without unfinished deploys', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    const results = screen.getByRole('region', { name: 'Places results' })
    expect(await within(results).findByRole('button', { name: /Busy Club/ })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Busy Club/ })).toHaveLength(1)
    expect(within(results).getByRole('button', { name: /Quiet Gallery/ })).toBeInTheDocument()
    expect(within(results).getByRole('button', { name: /Curated World/ })).toBeInTheDocument()
    expect(within(results).getByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /\bEmpty\b/ })).not.toBeInTheDocument()
  })
})

describe('when Filter & Sort is opened', () => {
  beforeEach(servePlaces)

  it('should offer Trending, chosen, and Most Active, and Compatible Only, on', async () => {
    await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(filters())
    expect(filters()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Trending' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Most Active' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })).toHaveAttribute('aria-checked', 'true')
  })

  it('should take the keyboard into Filter & Sort, toggle there, and give it back to the button on Cancel', async () => {
    await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
    filters().focus()
    await userEvent.keyboard('{Enter}')
    expect(screen.getByRole('menuitemradio', { name: 'Trending' })).toHaveFocus()
    await userEvent.keyboard('{End}')
    const compatible = screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })
    expect(compatible).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(compatible).toHaveAttribute('aria-checked', 'false')
    act(() => void dispatchCancelLayer())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(filters()).toHaveFocus()
  })

  it('should leave the focus off Filter & Sort and its list when the pointer opens it and picks a row', async () => {
    await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(filters())
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(document.activeElement).toBe(document.body)
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' }))
    expect(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })).toHaveAttribute('aria-checked', 'false')
    expect(document.activeElement).toBe(document.body)
  })

  it('should read the busiest places when Most Active is chosen', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(filters())
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Most Active' }))
    await waitFor(() => expect(requests().at(-1)).toContain('order_by=most_active'))
  })

  it('should read every scene, older SDKs too, once Compatible Only is turned off', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(filters())
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' }))
    expect(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(requests().at(-1)).not.toContain('only_sdk7'))
    expect(requests().at(-1)).toContain('order_by=like_score')
  })

  it('should keep the sort and the category together in one read', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(filters())
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Most Active' }))
    await userEvent.click(within(screen.getByRole('group', { name: 'Categories' })).getByRole('button', { name: 'art' }))
    await waitFor(() => expect(requests().at(-1)).toContain('categories=art'))
    expect(requests().at(-1)).toContain('order_by=most_active')
  })
})

describe('when the Recent section is chosen', () => {
  beforeEach(servePlaces)

  it('should show the places visited on this device, newest first, with no sort or filter', async () => {
    localStorage.setItem('lobby.recentPlaces', JSON.stringify(['other', 'busy']))
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(section('Recent'))
    expect(section('Recent')).toHaveAttribute('aria-current', 'true')
    expect(filters()).toBeDisabled()
    expect(screen.queryByRole('group', { name: 'Categories' })).toBeNull()
    expect(await screen.findByRole('heading', { level: 2, name: 'Recent (2)' })).toBeInTheDocument()
    const results = screen.getByRole('region', { name: 'Places results' })
    const cards = within(results).getAllByRole('button').filter((button) => /Other Scene|Busy Club/.test(button.textContent ?? ''))
    expect(cards.map((card) => (card.textContent?.includes('Other Scene') ? 'other' : 'busy'))).toEqual(['other', 'busy'])
  })

  it('should never be empty: before any visit it holds Genesis Plaza', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(section('Recent'))
    const results = screen.getByRole('region', { name: 'Places results' })
    expect(await within(results).findByRole('button', { name: /Genesis Plaza/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Recent (1)' })).toBeInTheDocument()
  })

  it('should give Filter & Sort back on Explore', async () => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(section('Recent'))
    expect(filters()).toBeDisabled()
    await userEvent.click(section('Explore'))
    expect(filters()).toBeEnabled()
  })
})

describe('when the player searches', () => {
  beforeEach(servePlaces)

  it('should search every place from a personal section, and Back should return to that section', async () => {
    vi.spyOn(auth, 'getLogin').mockResolvedValue(null)
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(section('Favorites'))
    const field = screen.getByRole('searchbox', { name: 'Search places' })
    await userEvent.type(field, 'club{Enter}')
    expect(await screen.findByRole('heading', { level: 2, name: 'Results for ‘club’ (5)' })).toBeInTheDocument()
    const read = requests().at(-1)!
    expect(read).toContain('search=club')
    expect(read).not.toContain('only_favorites')
    expect(section('Explore')).toHaveAttribute('aria-current', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(field).toHaveValue('')
    expect(section('Favorites')).toHaveAttribute('aria-current', 'true')
    expect(await screen.findByRole('heading', { level: 2, name: 'Favorites (0)' })).toBeInTheDocument()
  })

  it.each([true, false])('says a short search ignores Compatible Only, and a third character applies it again (on: %s)', async (on) => {
    render(<PlacesBrowser onPick={vi.fn()} />)
    const field = screen.getByRole('searchbox', { name: 'Search places' })
    if (!on) {
      await userEvent.click(filters())
      await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' }))
      await userEvent.click(filters())
    }
    fireEvent.change(field, { target: { value: 'ot' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(requests().some((url) => url.includes('/worlds?') && url.includes('search=ot'))).toBe(true))
    await userEvent.click(filters())
    const short = screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })
    expect(short).toHaveAttribute('aria-disabled', 'true')
    expect(short).toHaveAttribute('aria-checked', 'false')
    expect(short).toHaveAccessibleDescription('Search 3 or more characters to use it')
    await userEvent.click(short)
    await userEvent.click(filters())
    fireEvent.change(field, { target: { value: 'oth' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(requests().some((url) => url.includes('search=oth'))).toBe(true))
    const feed = requests().filter((url) => url.includes('search=oth')).at(-1) ?? ''
    expect(feed.includes('only_sdk7=true')).toBe(on)
    await userEvent.click(filters())
    const full = screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })
    expect(full).not.toHaveAttribute('aria-disabled')
    expect(full).toHaveAttribute('aria-checked', String(on))
  })

  it('shows the places a short search finds when the worlds search is down', async () => {
    const fetchMock = vi.fn((url: string) =>
      url.includes('/worlds')
        ? Promise.reject(new Error('worlds down'))
        : Promise.resolve(new Response(JSON.stringify({ ok: true, total: 1, data: url.includes('search=ot') ? [other] : [busy] })))
    )
    vi.stubGlobal('fetch', fetchMock)
    render(<PlacesBrowser onPick={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'ot' } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/worlds?'), expect.anything()))
    expect(await screen.findByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
    expect(screen.queryByText(/Couldn't load/)).toBeNull()
  })

  it('offers Retry when a short search finds neither places nor worlds because both are down', async () => {
    const fetchMock = vi.fn((url: string) =>
      url.includes('search=') ? Promise.reject(new Error('down')) : Promise.resolve(new Response(JSON.stringify({ ok: true, total: 1, data: [busy] })))
    )
    vi.stubGlobal('fetch', fetchMock)
    render(<PlacesBrowser onPick={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'ot' } })
    expect(await screen.findByText("Couldn't load places")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('shows a search match even when its record looks like an unfinished deploy', async () => {
    const untitled = place('tortilla', 'My Scene', {
      world: true,
      world_name: 'tortilla.dcl.eth',
      image: 'https://peer/content/contents/bafkreidj26s7aenyxfthfdibnqonzqm5ptc4iamml744gmcyuokewkr76y',
      user_count: 0
    })
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const data = url.includes('search=tortilla') ? [untitled] : []
        return Promise.resolve(new Response(JSON.stringify({ ok: true, total: data.length, data })))
      })
    )
    render(<PlacesBrowser onPick={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'tortilla' } })
    expect(await screen.findByRole('button', { name: /My Scene/ }, { timeout: 2000 })).toBeInTheDocument()
  })

  it('marks the results loading until they answer the current search', async () => {
    let answer: ((response: Response) => void) | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (!url.includes('search=gallery')) return Promise.resolve(new Response(JSON.stringify({ ok: true, total: 1, data: [other] })))
        return new Promise<Response>((resolve) => {
          answer = resolve
        })
      })
    )
    render(<PlacesBrowser onPick={vi.fn()} />)
    const results = screen.getByRole('region', { name: 'Places results' })
    await screen.findByRole('button', { name: /Other Scene/ })
    expect(results).toHaveAttribute('aria-busy', 'false')

    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'gallery' } })
    // the old cards stay while the box waits out its debounce: the panel says they are not this search's
    expect(screen.getByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
    expect(results).toHaveAttribute('aria-busy', 'true')
    await waitFor(() => expect(answer).toBeDefined(), { timeout: 2000 })
    expect(results).toHaveAttribute('aria-busy', 'true')

    answer!(new Response(JSON.stringify({ ok: true, total: 1, data: [empty] })))
    await screen.findByRole('button', { name: /Quiet Gallery/ })
    expect(results).toHaveAttribute('aria-busy', 'false')
  })

  it('should say no matches were found, with no Retry, and Explore places should go back to Explore', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      const data = url.includes('search=zzzz') ? [] : [busy]
      return Promise.resolve(new Response(JSON.stringify({ ok: true, total: data.length, data })))
    }))
    render(<PlacesBrowser onPick={vi.fn()} />)
    const results = screen.getByRole('region', { name: 'Places results' })
    await within(results).findByRole('button', { name: /Busy Club/ })
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'zzzz' } })
    expect(await within(results).findByText('No matches found', undefined, { timeout: 2000 })).toBeInTheDocument()
    expect(within(results).getByText('Try another search or explore what’s popular right now.')).toBeInTheDocument()
    expect(within(results).queryByRole('button', { name: 'Retry' })).toBeNull()
    await userEvent.click(within(results).getByRole('button', { name: 'Explore places' }))
    expect(await within(results).findByRole('button', { name: /Busy Club/ })).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search places' })).toHaveValue('')
  })
})

describe('when the grid scrolls to its end', () => {
  it('should load the next page with a spinner, and wait for Retry after a failed page while keeping the cards', async () => {
    vi.stubGlobal('IntersectionObserver', EndObserver)
    let failed = false
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.searchParams.get('offset') === '48' && !failed) { failed = true; throw new Error('page unavailable') }
      return new Response(JSON.stringify({ ok: true, total: 49, data: url.searchParams.get('offset') === '48' ? [other] : [busy] }))
    }))
    render(<PlacesBrowser onPick={vi.fn()} />)
    await screen.findByRole('button', { name: /Busy Club/ })
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull()

    // The first card can render before LoadMore starts observing the end of the grid.
    await waitFor(() => expect(EndObserver.live.size).toBe(1))
    act(() => EndObserver.scrollToEnd())
    expect(await screen.findByText("Couldn't load more places")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Busy Club/ })).toBeInTheDocument()
    // a failed page does not load itself again as the end stays in view
    expect(EndObserver.live.size).toBe(0)

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
    expect(EndObserver.live.size).toBe(0)
  })
})

describe('when a personal section is open', () => {
  const signedIn: auth.StoredLogin = {
    address: '0x1111111111111111111111111111111111111111',
    identity: {
      ephemeralIdentity: { address: '0x2222222222222222222222222222222222222222', publicKey: '', privateKey: '01'.repeat(32) },
      expiration: '2099-01-01T00:00:00Z',
      authChain: [{ type: 'SIGNER', payload: '0x1111111111111111111111111111111111111111', signature: '' }]
    }
  }
  const personalRequests = (fetchMock: ReturnType<typeof vi.fn>): unknown[] =>
    fetchMock.mock.calls.filter(([url]) => String(url).includes('only_favorites=true') || String(url).includes('owner='))

  async function openSection(name: string): Promise<HTMLElement> {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(section(name))
    const results = screen.getByRole('region', { name: 'Places results' })
    await waitFor(() => expect(results).toHaveAttribute('aria-busy', 'false'))
    return results
  }

  describe.each([
    ['signed out', null],
    ['a guest', { ...signedIn, guest: true }]
  ])('and the player is %s', (_label, login) => {
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
      fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true, total: 0, data: [] }))))
      vi.stubGlobal('fetch', fetchMock)
      vi.spyOn(auth, 'getLogin').mockResolvedValue(login)
    })

    it('should ask to sign in on Favorites, with no error and no Retry', async () => {
      const results = await openSection('Favorites')
      expect(within(results).getByText('Sign in to save favorites')).toBeInTheDocument()
      expect(within(results).queryByText("Couldn't load places")).toBeNull()
      expect(within(results).queryByRole('button', { name: 'Retry' })).toBeNull()
      expect(personalRequests(fetchMock)).toEqual([])
    })

    it('should ask to sign in on My Places, with no error, no Retry and no NAME offer', async () => {
      const results = await openSection('My Places')
      expect(within(results).getByText('Sign in to see your places')).toBeInTheDocument()
      expect(within(results).queryByRole('button', { name: 'Retry' })).toBeNull()
      expect(within(results).queryByRole('button', { name: /Get a name/i })).toBeNull()
      expect(personalRequests(fetchMock)).toEqual([])
    })
  })

  describe('and the player is signed in', () => {
    beforeEach(() => {
      servePlaces()
      vi.spyOn(auth, 'getLogin').mockResolvedValue(signedIn)
    })

    it.each([
      ['Favorites', 'only_favorites=true'],
      ['My Places', 'owner=']
    ])('should list %s whatever SDK built them, and offer no Compatible Only there', async (name, filter) => {
      await openSection(name)
      const read = requests().filter((url) => url.includes(filter))
      expect(read).toHaveLength(1)
      expect(read[0]).not.toContain('only_sdk7')
      await userEvent.click(filters())
      expect(screen.getByRole('menuitemradio', { name: 'Trending' })).toBeInTheDocument()
      expect(screen.queryByRole('menuitemcheckbox', { name: 'Compatible Only' })).toBeNull()
    })

    it('should keep Compatible Only on back in Explore', async () => {
      await openSection('Favorites')
      await userEvent.click(section('Explore'))
      await userEvent.click(filters())
      expect(screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })).toHaveAttribute('aria-checked', 'true')
    })
  })
})

describe('when the player uses the search field', () => {
    let fetchMock: ReturnType<typeof vi.fn>
    const searched = (term: string): unknown[] => fetchMock.mock.calls.filter(([url]) => String(url).includes(`search=${term}`))

    beforeEach(() => {
      fetchMock = vi.fn((url: string) => {
        const data = url.includes('search=plaza') ? [other] : [busy]
        return Promise.resolve(new Response(JSON.stringify({ ok: true, total: data.length, data })))
      })
      vi.stubGlobal('fetch', fetchMock)
    })

    it('should be the search box named Search places, a text field that keeps typed keys from the game', async () => {
      await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      expect(field).toHaveAttribute('placeholder', 'Search')
      expect(isEditableTarget(field)).toBe(true)
    })

    it('should focus the field from a pointer click anywhere on its box', async () => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      await userEvent.click(field.parentElement!)
      expect(field).toHaveFocus()
    })

    it('should run the search on Enter without waiting out the debounce', async () => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      fireEvent.change(field, { target: { value: 'plaza' } })
      expect(searched('plaza')).toEqual([])
      fireEvent.keyDown(field, { key: 'Enter' })
      await waitFor(() => expect(searched('plaza')).toHaveLength(1), { timeout: 150 })
    })

    it('should empty the query on Escape, as the native search field did, and bring the places back', async () => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      await userEvent.type(field, 'plaza{Enter}')
      expect(await screen.findByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
      await userEvent.keyboard('{Escape}')
      expect(field).toHaveValue('')
      expect(await screen.findByRole('button', { name: /Busy Club/ }, { timeout: 2000 })).toBeInTheDocument()
    })

    it('should leave Enter and Escape of an IME composition to the composition: no early search, no emptied query', async () => {
      await renderSettled(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      fireEvent.change(field, { target: { value: 'plaza' } })
      fireEvent.keyDown(field, { key: 'Enter', code: 'Enter', isComposing: true })
      fireEvent.keyDown(field, { key: 'Escape', code: 'Escape', keyCode: 229 })
      expect(field).toHaveValue('plaza')
      expect(searched('plaza')).toEqual([])
    })

    it('should empty the field from its clear button, bring the places back and give the keys back to the game', async () => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
      await userEvent.type(field, 'plaza{Enter}')
      expect(await screen.findByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
      expect(field).toHaveValue('')
      expect(await screen.findByRole('button', { name: /Busy Club/ }, { timeout: 2000 })).toBeInTheDocument()
      expect(isEditableTarget(document.activeElement)).toBe(false)
    })

    it.each([
      ['its clear button', async () => userEvent.click(screen.getByRole('button', { name: 'Clear search' }))],
      ['Escape', async () => userEvent.keyboard('{Escape}')]
    ])('should bring the places back from %s without waiting out the debounce, as Enter does', async (_, clear) => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      await userEvent.type(field, 'plaza{Enter}')
      expect(await screen.findByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
      await clear()
      expect(field).toHaveValue('')
      // The debounce is 300 ms: the places are back well before it.
      expect(await screen.findByRole('button', { name: /Busy Club/ }, { timeout: 150 })).toBeInTheDocument()
    })

    it('should keep the keyboard on the field box, not the page, when the keyboard presses Clear search, and give the keys back to the game', async () => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const field = screen.getByRole('searchbox', { name: 'Search places' })
      await userEvent.type(field, 'plaza{Enter}')
      expect(await screen.findByRole('button', { name: /Other Scene/ })).toBeInTheDocument()
      await userEvent.tab()
      expect(screen.getByRole('button', { name: 'Clear search' })).toHaveFocus()
      await userEvent.keyboard('{Enter}')
      expect(field).toHaveValue('')
      expect(document.activeElement).toBe(field.parentElement)
      expect(isEditableTarget(document.activeElement)).toBe(false)
    })

    it('should not search for a query of spaces only', async () => {
      render(<PlacesBrowser onPick={vi.fn()} />)
      const results = screen.getByRole('region', { name: 'Places results' })
      await within(results).findByRole('button', { name: /Busy Club/ })
      const before = fetchMock.mock.calls.length
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search places' }), { target: { value: '   ' } })
      fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search places' }), { key: 'Enter' })
      expect(results).toHaveAttribute('aria-busy', 'false')
      expect(fetchMock.mock.calls.slice(before).filter(([url]) => String(url).includes('search='))).toEqual([])
      expect(within(results).getByRole('button', { name: /Busy Club/ })).toBeInTheDocument()
    })
  })

import { describe, it, expect, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import { BRIDGE_CALL_TIMEOUT_MS } from '../../features/session/useEngineSession'
import { SessionProvider } from '../../features/session/SessionContext'
import { PREVIEW_MIN_ZOOM, type Wearable } from '@explorer-core/engine/protocol'
import { renderSession, enterAsGuest } from '../harness'

// DOMAIN: wearables (backpack) — catalog fetch, preview (non-persisting), equip.
describe('wearables domain', () => {
  const wearable = (urn: string, equipped = false): Wearable => ({
    urn,
    name: urn,
    rarity: 'common',
    category: 'hat',
    equipped
  })

  it('applies only the matching Fit acknowledgement, once', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    const callback = vi.fn()
    const fit = { panel: { x: 0, y: 40, width: 500, height: 850 }, inset: 32, lastZoom: 1, button: { x: 430, y: 835 }, updated: vi.fn(), applied: callback }
    act(() => h.session().backpack.zoom(PREVIEW_MIN_ZOOM, 0.5, fit))
    const first = h.driver.last('previewZoom')!.fit!.requestId
    act(() => h.session().backpack.zoom(PREVIEW_MIN_ZOOM, 0.5, fit))
    const current = h.driver.last('previewZoom')!.fit!.requestId
    h.driver.emit({ kind: 'previewFitted', requestId: first, zoom: 0.45 })
    expect(callback).not.toHaveBeenCalled()
    h.driver.emit({ kind: 'previewFitted', requestId: current, zoom: 0.7 })
    h.driver.emit({ kind: 'previewFitted', requestId: current, zoom: 0.8 })
    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0][0]).toBe(0.7)
    h.driver.emit({ kind: 'previewFitted', requestId: current, zoom: 0.63, update: 'reframe' })
    expect(fit.updated).toHaveBeenCalledWith(0.63, 'reframe')
    act(() => h.session().backpack.zoom(1, 0.5, 'outfit'))
    expect(h.driver.last('previewZoom')).toMatchObject({ zoom: 1, outfitChanged: true })
  })

  it.each(['timeout', 'cancelled'])('ignores updates for an old Fit after a second request ends (%s)', async (cause) => {
    const h = renderSession()
    await enterAsGuest(h)
    const fit = { panel: { x: 0, y: 40, width: 500, height: 850 }, inset: 32, lastZoom: 1, button: { x: 430, y: 835 }, updated: vi.fn(), applied: vi.fn() }
    vi.useFakeTimers()
    try {
      act(() => h.session().backpack.zoom(PREVIEW_MIN_ZOOM, 0.5, fit))
      const first = h.driver.last('previewZoom')!.fit!.requestId
      h.driver.emit({ kind: 'previewFitted', requestId: first, zoom: 0.6 })
      act(() => h.session().backpack.zoom(PREVIEW_MIN_ZOOM, 0.5, { ...fit, lastZoom: 0.6 }))
      const second = h.driver.last('previewZoom')!.fit!.requestId
      if (cause === 'timeout') act(() => vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS))
      else h.driver.emit({ kind: 'previewFitted', requestId: second, zoom: 0.6, cancelled: true })
      h.driver.emit({ kind: 'previewFitted', requestId: first, zoom: 0.3, update: 'reframe' })
      h.driver.emit({ kind: 'previewFitted', requestId: second, zoom: 1, update: 'reset' })
      expect(fit.updated).not.toHaveBeenCalled()
      expect(fit.applied).toHaveBeenLastCalledWith(0.6, true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases Fit if the bridge loses the reply and ignores a late response', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    const applied = vi.fn()
    vi.useFakeTimers()
    try {
      act(() => h.session().backpack.zoom(1, 0.5, { panel: { x: 0, y: 0, width: 300, height: 500 }, inset: 32, lastZoom: 0.63, button: { x: 240, y: 430 }, updated: vi.fn(), applied }))
      const requestId = h.driver.last('previewZoom')!.fit!.requestId
      act(() => vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS))
      expect(h.driver.last('previewZoom')).toEqual({ kind: 'previewZoom', zoom: 0.63, anchor: 0.5 })
      expect(applied).toHaveBeenCalledWith(0.63, true)
      h.driver.emit({ kind: 'previewFitted', requestId, zoom: 0.5 })
      expect(applied).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opening the backpack fetches wearables + emotes once', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getWearables')).toHaveLength(1)
    expect(h.driver.sentOf('getEmotes')).toHaveLength(1)
  })

  it('loadLook asks for the look once a session, without the emotes and without opening the backpack', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.loadLook?.())
    act(() => h.session().backpack.loadLook?.())
    expect(h.driver.sentOf('getWearables')).toHaveLength(1)
    expect(h.driver.sentOf('getEmotes')).toHaveLength(0)
    expect(h.session().backpack.open).toBe(false)
    // The Backpack opened later asks for its emotes, not the look again.
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getWearables')).toHaveLength(1)
    expect(h.driver.sentOf('getEmotes')).toHaveLength(1)
  })

  it('catalogPage populates the grid; the wearables stream carries the equipped set', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    // Grid is server-paginated: query, then the matching page populates the list + total.
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    expect(q).toMatchObject({ kind: 'catalogQuery', catalog: 'wearables', page: 0 })
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [wearable('urn:hat'), wearable('urn:hair', true)], total: 42, failed: false, requestId: q.requestId })
    expect(h.session().backpack.list).toHaveLength(2)
    expect(h.session().backpack.total).toBe(42)
    // A stale (older requestId) page is ignored.
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: false, requestId: q.requestId - 1 })
    expect(h.session().backpack.list).toHaveLength(2)
    // Equipped set is decoupled from the grid (drives the per-category slots).
    h.driver.emit({ kind: 'wearables', equipped: [wearable('urn:mask', true)] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:mask'])
  })

  it('keeps a built-in sweater at full size and fits a custom preview until it is cleared', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    const shirt = { ...wearable('urn:decentraland:off-chain:base-avatars:f_sweater', true), category: 'upper_body' }
    const wings = { ...wearable('urn:wings', true), category: 'upper_body' }
    h.driver.emit({ kind: 'wearables', equipped: [shirt] })
    const page = () => {
      const session = h.session()
      return (
        <SessionProvider value={session}>
          <BackpackPage backpack={session.backpack} emotes={session.emotes} profile={session.profile} onNavigate={() => {}} setEngineViewport={() => {}} />
        </SessionProvider>
      )
    }
    const view = render(page())
    const fit = async (zoom: number) => {
      view.rerender(page())
      await userEvent.click(screen.getByRole('button', { name: 'Fit avatar in view' }))
      expect(h.driver.last('previewZoom')).toMatchObject({ zoom })
    }
    await fit(1)
    act(() => h.session().backpack.preview([wings.urn]))
    await fit(PREVIEW_MIN_ZOOM)
    act(() => h.session().backpack.preview([]))
    await fit(PREVIEW_MIN_ZOOM)
    act(() => h.session().backpack.preview(null))
    await fit(1)
    act(() => h.session().backpack.preview([shirt.urn]))
    act(() => h.session().backpack.previewOutfit(0))
    expect(h.driver.last('previewAvatar')).toMatchObject({ urns: null })
    h.driver.emit({ kind: 'wearables', equipped: [wings] })
    await fit(PREVIEW_MIN_ZOOM)
    act(() => h.session().backpack.restoreOutfitPreview())
    h.driver.emit({ kind: 'wearables', equipped: [shirt] })
    await fit(1)
    await fit(1)
  })

  it("matches the grid's items to worn ones spelled in another case", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const { requestId } = h.driver.last('catalogQuery') as { requestId: number }
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [wearable('urn:Hat'), wearable('urn:hair')], total: 2, failed: false, requestId })
    const worn = (): string[] => h.session().backpack.list.filter((w) => w.equipped).map((w) => w.urn)
    h.driver.emit({ kind: 'wearables', equipped: [wearable('urn:hat', true)] })
    expect(worn()).toEqual(['urn:Hat'])
    h.driver.emit({ kind: 'wearables', equipped: [] })
    expect(worn()).toEqual([])
    act(() => h.session().backpack.equip(['urn:hat']))
    expect(worn()).toEqual(['urn:Hat'])
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:Hat'])
  })

  it.each(['EQUIP', 'double-click', 'Unequip Hat'])('%s waits for the full look when the first page arrives early', async (action) => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    const page = () => {
      const session = h.session()
      return (
        <SessionProvider value={session}>
          <BackpackPage backpack={session.backpack} emotes={session.emotes} profile={session.profile} onNavigate={() => {}} setEngineViewport={() => {}} />
        </SessionProvider>
      )
    }
    const view = render(page())
    const hat = wearable('urn:hat', true)
    const glasses = { ...wearable('urn:glasses'), category: 'eyewear', name: 'Sunglasses' }
    h.driver.emit({
      kind: 'catalogPage', catalog: 'wearables', items: [hat, glasses], total: 42, failed: false,
      requestId: h.driver.last('catalogQuery')!.requestId
    })
    view.rerender(page())
    expect(screen.queryByRole('button', { name: 'Sunglasses' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Unequip Hat' })).toBeNull()
    expect(h.driver.sentOf('equip')).toHaveLength(0)

    // The shirt and old glasses are on other pages. Only the glasses should be replaced.
    const shirt = { ...wearable('urn:shirt', true), category: 'upper_body' }
    const oldGlasses = { ...wearable('urn:old', true), category: 'eyewear' }
    h.driver.emit({ kind: 'wearables', equipped: [hat, shirt, oldGlasses] })
    view.rerender(page())
    if (action === 'Unequip Hat') {
      await userEvent.click(screen.getByRole('button', { name: 'Unequip Hat' }))
      expect(h.driver.sentOf('equip')).toEqual([{ kind: 'equip', urns: [shirt.urn, oldGlasses.urn] }])
      return
    }
    const card = screen.getByRole('button', { name: 'Sunglasses' })
    if (action === 'EQUIP') {
      await userEvent.hover(card)
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
    } else await userEvent.dblClick(card)
    expect(h.driver.sentOf('equip')).toEqual([{ kind: 'equip', urns: [hat.urn, shirt.urn, glasses.urn] }])
  })

  it('retries a failed first look and accepts an empty equipped set', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    h.driver.emit({
      kind: 'catalogPage', catalog: 'wearables', items: [wearable('urn:hat')], total: 1, failed: false,
      requestId: h.driver.last('catalogQuery')!.requestId
    })
    h.driver.emit({ kind: 'requestFailed', request: 'getWearables', error: 'timeout' })
    expect(h.session().backpack).toMatchObject({ loading: false, failed: true, list: [] })
    act(() => h.session().backpack.retry())
    expect(h.driver.sentOf('getWearables')).toHaveLength(2)
    expect(h.session().backpack.loading).toBe(true)
    h.driver.emit({ kind: 'wearables', equipped: [] })
    expect(h.session().backpack).toMatchObject({ loading: false, failed: false, list: [wearable('urn:hat')] })
  })

  it.each(['failed', 'unanswered'])('retries a %s page together with an unanswered look', async (status) => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      act(() => h.session().backpack.toggle())
      const query = { page: 1, pageSize: 16, category: 'hat' }
      act(() => h.session().backpack.query(query))
      const page = { kind: 'catalogPage', catalog: 'wearables', total: 0 } as const
      if (status === 'failed') h.driver.emit({ ...page, items: [], failed: true, requestId: h.driver.last('catalogQuery')!.requestId })
      act(() => vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS))
      expect(h.session().backpack).toMatchObject({ loading: false, failed: true })
      act(() => h.session().backpack.retry())
      expect(h.driver.sentOf('getWearables')).toHaveLength(2)
      expect(h.driver.sentOf('catalogQuery')).toHaveLength(2)
      expect(h.driver.last('catalogQuery')).toMatchObject(query)
      h.driver.emit({ ...page, items: [], failed: false, requestId: h.driver.last('catalogQuery')!.requestId })
      h.driver.emit({ kind: 'wearables', equipped: [] })
      act(() => vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS))
      expect(h.session().backpack).toMatchObject({ loading: false, failed: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('hides category actions during a fresh lookup even if a late reply filled the previous look', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      act(() => h.session().backpack.toggle())
      act(() => vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS))
      expect(h.session().backpack.failed).toBe(true)
      const hat = wearable('urn:hat', true)
      h.driver.emit({ kind: 'wearables', equipped: [hat] })
      expect(h.session().backpack).toMatchObject({ failed: false, equipped: [hat] })
      act(() => h.session().backpack.toggle())
      act(() => h.session().backpack.toggle())
      expect(h.driver.sentOf('getWearables')).toHaveLength(2)
      expect(h.session().backpack).toMatchObject({ loading: true, equipped: [], list: [] })
      const mask = wearable('urn:mask', true)
      h.driver.emit({ kind: 'wearables', equipped: [mask] })
      expect(h.session().backpack).toMatchObject({ loading: false, equipped: [mask] })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a fresh Backpack open after sign-out leaves the failed look behind', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    h.driver.emit({ kind: 'requestFailed', request: 'getWearables', error: 'lookup failed' })
    expect(h.session().backpack.failed).toBe(true)
    act(() => h.session().logout())
    expect(h.session().backpack).toMatchObject({ loading: false, failed: false, list: [], equipped: [] })
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getWearables')).toHaveLength(1)
    expect(h.session().backpack).toMatchObject({ loading: true, failed: false })
  })

  it('Revert waits for the deployed look before showing cards and category actions again', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const hat = wearable('urn:hat', true)
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [hat], total: 1, failed: false, requestId: h.driver.last('catalogQuery')!.requestId })
    h.driver.emit({ kind: 'wearables', equipped: [hat] })
    act(() => h.session().backpack.revertSave())
    expect(h.driver.sentOf('getWearables')).toHaveLength(2)
    expect(h.session().backpack).toMatchObject({ loading: true, list: [], equipped: [] })
    const previous = wearable('urn:previous', true)
    h.driver.emit({ kind: 'wearables', equipped: [previous] })
    expect(h.session().backpack).toMatchObject({ loading: false, list: [{ ...hat, equipped: false }], equipped: [previous] })
  })

  it('preview posts previewAvatar; null clears it', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.preview(['urn:hat']))
    expect(h.driver.last('previewAvatar')).toEqual({ kind: 'previewAvatar', urns: ['urn:hat'] })
    act(() => h.session().backpack.preview(null))
    expect(h.driver.last('previewAvatar')).toEqual({ kind: 'previewAvatar', urns: null })
  })

  it('equip posts the full set and optimistically flips equipped', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [wearable('urn:hat')], total: 1, failed: false, requestId: q.requestId })
    act(() => h.session().backpack.equip(['urn:hat']))
    expect(h.driver.last('equip')).toEqual({ kind: 'equip', urns: ['urn:hat'] })
    // Optimistic flip on the current page.
    expect(h.session().backpack.list.find((w) => w.urn === 'urn:hat')?.equipped).toBe(true)
  })

  // Regression: the real bridge emits `wearables` only once (at load) — it never re-emits after an
  // equip deploy. So `backpack.equipped` must stay authoritative from the optimistic rebuild, or each
  // subsequent equip (built via equipSetWith from the equipped set) drops the previously-equipped
  // items. (The mock masks this by re-emitting; this test never re-emits.)
  it('sequential cross-category equips accumulate without a wearables re-emit', async () => {
    // Mirrors BackpackPage's equipSetWith: keep every equipped item of a different category, add w.
    const equipSetWith = (equipped: Wearable[], w: Wearable): string[] =>
      [...equipped.filter((x) => x.category !== w.category).map((x) => x.urn), w.urn]
    const hat = { ...wearable('urn:hat', true), category: 'hat' }
    const shoes = { ...wearable('urn:shoes'), category: 'feet' }
    const pants = { ...wearable('urn:pants'), category: 'lower_body' }

    const h = renderSession()
    await enterAsGuest(h)
    // Initial equipped set (the one-and-only wearables emit) and a catalog page holding the pool.
    h.driver.emit({ kind: 'wearables', equipped: [hat] })
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [shoes, pants], total: 2, failed: false, requestId: q.requestId })

    // Equip shoes (different category) — no re-emit follows.
    act(() => h.session().backpack.equip(equipSetWith(h.session().backpack.equipped, shoes)))
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:hat', 'urn:shoes'])

    // Equip pants (a third category) — before the fix this deployed [hat, pants], dropping shoes.
    act(() => h.session().backpack.equip(equipSetWith(h.session().backpack.equipped, pants)))
    expect(h.driver.last('equip')).toEqual({ kind: 'equip', urns: ['urn:hat', 'urn:shoes', 'urn:pants'] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:hat', 'urn:shoes', 'urn:pants'])
    // Categories survive the rebuild, so the per-category slots stay correct.
    expect(h.session().backpack.equipped.map((w) => w.category)).toEqual(['hat', 'feet', 'lower_body'])
  })

  // Regression: equipping a saved outfit deploys via setAvatar, which pushes no wearables update, so
  // the bridge re-emits the equipped set it resolved from the outfit's wearables BY URN — independent
  // of the loaded catalog page. Before the fix the session rebuilt the set from `catalog page ∪
  // equipped`, dropping any outfit item that wasn't on the current page; the next single-item equip
  // then deployed without it. Here the outfit's boots are OFF the loaded page: they must still land in
  // the equipped set and survive a later equip. (The mock masks this by re-emitting; the real bridge
  // now does too.)
  it('equipping a saved outfit takes the bridge-resolved set, keeping off-page items', async () => {
    const shirt = { ...wearable('urn:shirt'), category: 'upper_body' }
    // Stale-equipped on the page: the pre-outfit look wears the hat, the outfit doesn't.
    const hat = { ...wearable('urn:hat', true), category: 'hat' }

    const h = renderSession()
    await enterAsGuest(h)
    // Loaded catalog page holds shirt + hat only — the outfit's boots live on another page.
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [shirt, hat], total: 40, failed: false, requestId: q.requestId })

    // Equip the outfit — the session only dispatches; it no longer rebuilds the set client-side.
    act(() => h.session().backpack.equipOutfit(0))
    expect(h.driver.last('equipOutfit')).toEqual({ kind: 'equipOutfit', slot: 0 })
    // The bridge resolves the outfit by urn (incl. the off-page boots) and re-emits the full set.
    h.driver.emit({ kind: 'wearables', equipped: [
      { ...wearable('urn:shirt', true), category: 'upper_body' },
      { ...wearable('urn:boots', true), category: 'feet' }
    ] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:shirt', 'urn:boots'])
    // The emit also reconciles the page's per-item flags — without it the hat card kept its stale
    // equipped marker (and shadowed the hat slot via page-priority) while the avatar wore no hat.
    expect(h.session().backpack.list.map((w) => [w.urn, w.equipped])).toEqual([
      ['urn:shirt', true],
      ['urn:hat', false]
    ])

    // Now equip a hat (a new category) — before the fix the dropped boots never reached here; the
    // equipped set is authoritative, so equipSetWith keeps them.
    const equipSetWith = (equipped: Wearable[], w: Wearable): string[] =>
      [...equipped.filter((x) => x.category !== w.category).map((x) => x.urn), w.urn]
    act(() => h.session().backpack.equip(equipSetWith(h.session().backpack.equipped, hat)))
    expect(h.driver.last('equip')).toEqual({ kind: 'equip', urns: ['urn:shirt', 'urn:boots', 'urn:hat'] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:shirt', 'urn:boots', 'urn:hat'])
  })

  describe('a catalog page that fails to load', () => {
    const page = (requestId: number, items: Wearable[], failed = false) =>
      ({ kind: 'catalogPage', catalog: 'wearables', items, total: items.length, failed, requestId }) as const

    it('reports the failure instead of an empty page, and Retry asks for the same page again', async () => {
      const h = renderSession()
      await enterAsGuest(h)
      act(() => h.session().backpack.query({ page: 2, pageSize: 16, category: 'hat', orderBy: 'rarity', direction: 'desc' }))
      const first = h.driver.last('catalogQuery')!
      h.driver.emit(page(first.requestId, [], true))
      expect(h.session().backpack.failed).toBe(true)
      expect(h.session().backpack.loading).toBe(false)

      act(() => h.session().backpack.retry())
      const again = h.driver.last('catalogQuery')!
      expect(again).toEqual({ ...first, requestId: again.requestId })
      expect(again.requestId).toBeGreaterThan(first.requestId)
      expect(h.session().backpack.loading).toBe(true)

      h.driver.emit(page(again.requestId, [wearable('urn:hat')]))
      expect(h.session().backpack.failed).toBe(false)
      expect(h.session().backpack.list.map((w) => w.urn)).toEqual(['urn:hat'])
    })

    it('a Retry that fails again still reports the failure', async () => {
      const h = renderSession()
      await enterAsGuest(h)
      act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
      h.driver.emit(page(h.driver.last('catalogQuery')!.requestId, [], true))
      act(() => h.session().backpack.retry())
      h.driver.emit(page(h.driver.last('catalogQuery')!.requestId, [], true))
      expect(h.session().backpack.failed).toBe(true)
      expect(h.session().backpack.loading).toBe(false)
      expect(h.session().backpack.list).toEqual([])
    })

    it('an empty page that loaded is not a failure', async () => {
      const h = renderSession()
      await enterAsGuest(h)
      act(() => h.session().backpack.query({ page: 0, pageSize: 16, category: 'hat' }))
      h.driver.emit(page(h.driver.last('catalogQuery')!.requestId, []))
      expect(h.session().backpack.failed).toBe(false)
      expect(h.session().backpack.list).toEqual([])
    })

    it('a failure answering a query the user has already left is ignored', async () => {
      const h = renderSession()
      await enterAsGuest(h)
      act(() => h.session().backpack.query({ page: 0, pageSize: 16, category: 'hat' }))
      const hat = h.driver.last('catalogQuery')!
      // Another category is picked while the hat page is still in flight.
      act(() => h.session().backpack.query({ page: 0, pageSize: 16, category: 'feet' }))
      const feet = h.driver.last('catalogQuery')!
      h.driver.emit(page(feet.requestId, [{ ...wearable('urn:boots'), category: 'feet' }]))
      h.driver.emit(page(hat.requestId, [], true))
      expect(h.session().backpack.failed).toBe(false)
      expect(h.session().backpack.list.map((w) => w.urn)).toEqual(['urn:boots'])
    })

    it('a new category after a failure loads it and clears the failure', async () => {
      const h = renderSession()
      await enterAsGuest(h)
      act(() => h.session().backpack.query({ page: 0, pageSize: 16, category: 'hat' }))
      h.driver.emit(page(h.driver.last('catalogQuery')!.requestId, [], true))
      act(() => h.session().backpack.query({ page: 0, pageSize: 16, category: 'feet' }))
      // Retry now asks for the category on screen, not the one that failed.
      act(() => h.session().backpack.retry())
      expect(h.driver.last('catalogQuery')).toMatchObject({ category: 'feet' })
      h.driver.emit(page(h.driver.last('catalogQuery')!.requestId, [{ ...wearable('urn:boots'), category: 'feet' }]))
      expect(h.session().backpack.failed).toBe(false)
      expect(h.session().backpack.list.map((w) => w.urn)).toEqual(['urn:boots'])
    })
  })
})

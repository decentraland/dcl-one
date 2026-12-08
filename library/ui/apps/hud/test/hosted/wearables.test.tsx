import { describe, it, expect } from 'vitest'
import { act } from '@testing-library/react'
import type { Wearable } from '@explorer-core/engine/protocol'
import { renderSession, enterAsGuest } from '../harness'

describe('wearables domain', () => {
  const wearable = (urn: string, equipped = false): Wearable => ({
    urn,
    name: urn,
    rarity: 'common',
    category: 'hat',
    equipped
  })

  it('opening the backpack fetches wearables + emotes once', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getWearables')).toHaveLength(1)
    expect(h.driver.sentOf('getEmotes')).toHaveLength(1)
  })

  it('catalogPage populates the grid; the wearables stream carries the equipped set', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    expect(q).toMatchObject({ kind: 'catalogQuery', catalog: 'wearables', page: 0 })
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [wearable('urn:hat'), wearable('urn:hair', true)], total: 42, failed: false, requestId: q.requestId })
    expect(h.session().backpack.list).toHaveLength(2)
    expect(h.session().backpack.total).toBe(42)
    // A stale (older requestId) page is ignored.
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: false, requestId: q.requestId - 1 })
    expect(h.session().backpack.list).toHaveLength(2)
    h.driver.emit({ kind: 'wearables', equipped: [wearable('urn:mask', true)] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:mask'])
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
    expect(h.session().backpack.list.find((w) => w.urn === 'urn:hat')?.equipped).toBe(true)
  })

  // Regression: the real bridge emits `wearables` only once (at load) — it never re-emits after an
  // equip deploy. So `backpack.equipped` must stay authoritative from the optimistic rebuild, or each
  // subsequent equip (built via equipSetWith from the equipped set) drops the previously-equipped
  // items. (The mock masks this by re-emitting; this test never re-emits.)
  it('sequential cross-category equips accumulate without a wearables re-emit', async () => {
    const equipSetWith = (equipped: Wearable[], w: Wearable): string[] =>
      [...equipped.filter((x) => x.category !== w.category).map((x) => x.urn), w.urn]
    const hat = { ...wearable('urn:hat', true), category: 'hat' }
    const shoes = { ...wearable('urn:shoes'), category: 'feet' }
    const pants = { ...wearable('urn:pants'), category: 'lower_body' }

    const h = renderSession()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'wearables', equipped: [hat] })
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [shoes, pants], total: 2, failed: false, requestId: q.requestId })

    act(() => h.session().backpack.equip(equipSetWith(h.session().backpack.equipped, shoes)))
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:hat', 'urn:shoes'])

    act(() => h.session().backpack.equip(equipSetWith(h.session().backpack.equipped, pants)))
    expect(h.driver.last('equip')).toEqual({ kind: 'equip', urns: ['urn:hat', 'urn:shoes', 'urn:pants'] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:hat', 'urn:shoes', 'urn:pants'])
    expect(h.session().backpack.equipped.map((w) => w.category)).toEqual(['hat', 'feet', 'lower_body'])
  })

  it('equipping a saved outfit takes the bridge-resolved set, keeping off-page items', async () => {
    const shirt = { ...wearable('urn:shirt'), category: 'upper_body' }
    const hat = { ...wearable('urn:hat', true), category: 'hat' }

    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.query({ page: 0, pageSize: 16 }))
    const q = h.driver.last('catalogQuery') as { requestId: number }
    h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: [shirt, hat], total: 40, failed: false, requestId: q.requestId })

    act(() => h.session().backpack.equipOutfit(0))
    expect(h.driver.last('equipOutfit')).toEqual({ kind: 'equipOutfit', slot: 0 })
    h.driver.emit({ kind: 'wearables', equipped: [
      { ...wearable('urn:shirt', true), category: 'upper_body' },
      { ...wearable('urn:boots', true), category: 'feet' }
    ] })
    expect(h.session().backpack.equipped.map((w) => w.urn)).toEqual(['urn:shirt', 'urn:boots'])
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
      act(() => h.session().backpack.retry())
      expect(h.driver.last('catalogQuery')).toMatchObject({ category: 'feet' })
      h.driver.emit(page(h.driver.last('catalogQuery')!.requestId, [{ ...wearable('urn:boots'), category: 'feet' }]))
      expect(h.session().backpack.failed).toBe(false)
      expect(h.session().backpack.list.map((w) => w.urn)).toEqual(['urn:boots'])
    })
  })
})

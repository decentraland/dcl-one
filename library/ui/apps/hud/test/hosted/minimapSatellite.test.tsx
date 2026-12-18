// DOMAIN: the satellite detail the minimap asks for: the level its zoom shows in the screen's own
// pixels, as the full map asks, so a closer zoom draws finer imagery; and a finer tile drawn at its
// own size where its base chunk sits.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { DETAIL_BASE_LEVEL, levelFor, tileRect } from '@explorer-core/features/map/atlas'
import type { DetailTile, DetailView } from '@explorer-core/features/map/satelliteTiles'
import { MIN_VISIBLE_METERS, saveZoom } from '@explorer-core/features/minimap/minimapPrefs'
import { Minimap } from '../../features/minimap/Minimap'
import { fakeSession, renderSettled } from '../harness'

// The tile store the minimap reports its view to, standing in for the one that loads the tiles.
const detail = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state = { views: [] as (DetailView | null)[], tiles: [] as readonly DetailTile[] }
  const store = {
    setView: (view: DetailView | null): void => { state.views.push(view) },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: (): readonly DetailTile[] => state.tiles
  }
  const publish = (tiles: readonly DetailTile[]): void => {
    state.tiles = tiles
    listeners.forEach((listener) => listener())
  }
  return { state, store, publish }
})
vi.mock('@explorer-core/features/map/satelliteTiles', async (original) => ({
  ...await original<typeof import('@explorer-core/features/map/satelliteTiles')>(),
  satelliteDetailForHost: () => detail.store
}))
vi.mock('@explorer-core/features/map/mapApi', async (original) => ({
  ...await original<typeof import('@explorer-core/features/map/mapApi')>(),
  fetchPlaceAt: vi.fn(async () => null),
  fetchLiveEvents: vi.fn(async () => []),
  fetchPoiParcels: vi.fn(async () => []),
  fetchPeers: vi.fn(async () => [])
}))

const lastView = (): DetailView | null => detail.state.views.at(-1) ?? null
const width = (view: DetailView | null): number => (view == null ? NaN : view.rect.xMax - view.rect.xMin)
/** The parcels the rotated square of `meters` shows, a quarter of that again on each side. */
const reach = (meters: number): number => (meters / 16) * Math.SQRT2 * 1.5

async function renderMinimap(): Promise<ReturnType<typeof renderSettled>> {
  const session = fakeSession()
  return renderSettled(<Minimap minimap={session.minimap} map={session.map} sceneTitle="Genesis Plaza" setEngineViewport={vi.fn()} />)
}

let pixelRatio: PropertyDescriptor | undefined
beforeEach(() => {
  localStorage.clear()
  detail.state.views = []
  detail.state.tiles = []
  pixelRatio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
})
afterEach(() => {
  cleanup()
  if (pixelRatio) Object.defineProperty(window, 'devicePixelRatio', pixelRatio)
  else delete (window as { devicePixelRatio?: number }).devicePixelRatio
})

describe('the minimap satellite detail', () => {
  it('asks for finer levels as it zooms in', async () => {
    await renderMinimap()
    // the default 256 m over 240 px: 15 px a parcel, the base level
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(15))
    expect(levelFor(lastView()!.pxPerParcel)).toBe(DETAIL_BASE_LEVEL)
    expect(width(lastView())).toBeCloseTo(reach(256), 6)

    // each step eases, then commits its zoom, which re-renders the button
    const zoomIn = screen.getByRole<HTMLButtonElement>('button', { name: 'Zoom in' })
    for (let steps = 0; !zoomIn.disabled && steps < 10; steps++) {
      const before = localStorage.getItem('dcl-minimap-zoom')
      fireEvent.click(zoomIn)
      await waitFor(() => expect(localStorage.getItem('dcl-minimap-zoom')).not.toBe(before))
    }
    expect(zoomIn.disabled).toBe(true)
    // 64 m over 240 px is 60 px a parcel, two levels finer. The last step reports that level while
    // it eases, over a square that already covers the 64 m one, so the end of it asks for no more.
    expect(levelFor(60)).toBe(DETAIL_BASE_LEVEL + 2)
    expect(levelFor(lastView()!.pxPerParcel)).toBe(DETAIL_BASE_LEVEL + 2)
    expect(width(lastView())).toBeGreaterThan((64 / 16) * Math.SQRT2)
    expect(width(lastView())).toBeLessThan(reach(256) / 2)
  })

  it("counts the screen's pixels, around the player", async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    saveZoom(MIN_VISIBLE_METERS)
    await renderMinimap()
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(120))
    expect(levelFor(120)).toBe(DETAIL_BASE_LEVEL + 3)
    const { rect } = lastView()!
    // the player stands at the origin: the view is centred within a parcel of it
    expect(Math.abs((rect.xMin + rect.xMax) / 2)).toBeLessThanOrEqual(1)
    expect(Math.abs((rect.yMin + rect.yMax) / 2)).toBeLessThanOrEqual(1)
  })

  it('draws a finer tile at its own size, where its part of the base chunk sits', async () => {
    const { container } = await renderMinimap()
    const url = 'https://tiles.example.test/5/12,12.jpg'
    act(() => detail.publish([{ key: '5/12,12', level: 5, url, rect: tileRect({ level: 5, i: 12, j: 12 }) }]))
    const img = container.querySelector<HTMLImageElement>(`img[src="${url}"]`)
    // level 5 is a quarter of chunk (3, 3) a side, 40 parcels at 32 px: 1280 px a chunk
    expect(img?.getAttribute('width')).toBe('320')
    expect(img?.style.left).toBe(`${3 * 1280 + 16}px`)
    expect(img?.style.top).toBe(`${3 * 1280 - 16}px`)
  })
})

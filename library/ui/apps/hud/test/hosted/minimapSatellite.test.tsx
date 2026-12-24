// DOMAIN: the satellite detail the minimap asks for: the level its zoom shows in the screen's own
// pixels, as the full map asks, so a closer zoom draws finer imagery; and a finer tile drawn at its
// own size where its base chunk sits.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { DETAIL_BASE_LEVEL, levelFor, tileRect } from '@explorer-core/features/map/atlas'
import { TILE_BASE_URL } from '@explorer-core/features/map/satellitePyramid'
import type { DetailTile, DetailView } from '@explorer-core/features/map/satelliteTiles'
import { DEFAULT_VISIBLE_METERS, MIN_VISIBLE_METERS, loadZoom, saveRotation, saveZoom } from '@explorer-core/features/minimap/minimapPrefs'
import { notifyHudScaleSubscribers } from '@explorer-core/lib/hudScale'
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
// where the base chunks are read from: by default the community's, at once, as where no tile source names a set
const chunkSource = vi.hoisted(() => ({ current: { ready: true, prefix: null as string | null } }))
vi.mock('@explorer-core/features/map/satelliteTiles', async (original) => ({
  ...await original<typeof import('@explorer-core/features/map/satelliteTiles')>(),
  satelliteDetailForHost: () => detail.store,
  // no manifest read for the set a tile source may name
  baseChunksForHost: () => ({ subscribe: () => () => undefined, getSnapshot: () => chunkSource.current })
}))
// the zooms the minimap commits
const zooms = vi.hoisted(() => [] as number[])
vi.mock('@explorer-core/features/minimap/minimapPrefs', async (original) => {
  const prefs = await original<typeof import('@explorer-core/features/minimap/minimapPrefs')>()
  return {
    ...prefs,
    saveZoom: (meters: number): void => {
      zooms.push(meters)
      prefs.saveZoom(meters)
    }
  }
})
// the renders of the minimap itself, which reads its marker layers' data on each
const renders = vi.hoisted(() => ({ count: 0 }))
vi.mock('../../features/map/useMapLayerData', async (original) => {
  const { useMapLayerData } = await original<typeof import('../../features/map/useMapLayerData')>()
  return {
    useMapLayerData: (...args: Parameters<typeof useMapLayerData>): ReturnType<typeof useMapLayerData> => {
      renders.count++
      return useMapLayerData(...args)
    }
  }
})
vi.mock('@explorer-core/features/map/mapApi', async (original) => ({
  ...await original<typeof import('@explorer-core/features/map/mapApi')>(),
  fetchPlaceAt: vi.fn(async () => null),
  fetchLiveEvents: vi.fn(async () => []),
  fetchPoiParcels: vi.fn(async () => []),
  fetchPeers: vi.fn(async () => [])
}))

const lastView = (): DetailView | null => detail.state.views.at(-1) ?? null
const width = (view: DetailView | null): number => (view == null ? NaN : view.rect.xMax - view.rect.xMin)
const centre = (view: DetailView): { x: number; y: number } => ({ x: (view.rect.xMin + view.rect.xMax) / 2, y: (view.rect.yMin + view.rect.yMax) / 2 })
/** The parcels across the square of `meters` (its diagonal when the map turns), a quarter of that again on each side. */
const reach = (meters: number, turns = false): number => (meters / 16) * (turns ? Math.SQRT2 : 1) * 1.5
/** Lays the minimap out, which jsdom never does: `width()` layout px across, drawn `onScreen()` px wide. */
function layOut(width: () => number, onScreen: () => number): void {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(width)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
    const w = onScreen()
    return { x: 0, y: 0, top: 0, left: 0, width: w, height: w, right: w, bottom: w, toJSON: () => ({}) } as DOMRect
  })
}
const setPixelRatio = (value: number): void => {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value })
}

async function renderMinimap(session = fakeSession()): Promise<ReturnType<typeof renderSettled>> {
  return renderSettled(<Minimap minimap={session.minimap} map={session.map} sceneTitle="Genesis Plaza" setEngineViewport={vi.fn()} />)
}

function installFrameClock(): void {
  vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
}

let pixelRatio: PropertyDescriptor | undefined
beforeEach(() => {
  localStorage.clear()
  // a host may keep the HUD's prefs outside localStorage
  saveZoom(DEFAULT_VISIBLE_METERS)
  detail.state.views = []
  detail.state.tiles = []
  chunkSource.current = { ready: true, prefix: null }
  // its 240 px at --ui-scale 1
  layOut(
    () => 240,
    () => 240
  )
  pixelRatio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (pixelRatio) Object.defineProperty(window, 'devicePixelRatio', pixelRatio)
  else delete (window as { devicePixelRatio?: number }).devicePixelRatio
})

describe('the minimap base chunks', () => {
  const NODE_SET = 'https://node.test/satellite-maps/base/v1'
  const baseImages = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll('img'))
      .map((img) => img.getAttribute('src') ?? '')
      .filter((src) => src.startsWith(TILE_BASE_URL) || src.startsWith(NODE_SET))

  it("draws the community's chunks where no tile source names a set", async () => {
    const { container } = await renderMinimap()
    await waitFor(() => expect(baseImages(container).length).toBeGreaterThan(0))
    expect(baseImages(container).every((src) => src.startsWith(TILE_BASE_URL))).toBe(true)
  })

  it("draws the chunks from the tile source's set once its manifest names one", async () => {
    chunkSource.current = { ready: true, prefix: NODE_SET }
    const { container } = await renderMinimap()
    await waitFor(() => expect(baseImages(container).length).toBeGreaterThan(0))
    expect(baseImages(container).every((src) => src.startsWith(`${NODE_SET}/`) && src.endsWith('.jpg'))).toBe(true)
  })

  it('draws no chunk before the manifest has said where they are', async () => {
    chunkSource.current = { ready: false, prefix: null }
    const { container } = await renderMinimap()
    // the satellite map is showing: it has reported the view it wants tiles for
    await waitFor(() => expect(lastView()).not.toBeNull())
    expect(baseImages(container)).toEqual([])
    // and the chunks come once the manifest has answered
    chunkSource.current = { ready: true, prefix: null }
    detail.publish([])
    await waitFor(() => expect(baseImages(container).length).toBeGreaterThan(0))
  })
})

describe('the minimap satellite detail', () => {
  it('asks for finer levels as it zooms in', async () => {
    installFrameClock()
    await renderMinimap()
    act(() => vi.advanceTimersByTime(100))
    // the default 256 m over 240 px: 15 px a parcel, the base level
    expect(lastView()?.pxPerParcel).toBe(15)
    expect(levelFor(lastView()!.pxPerParcel)).toBe(DETAIL_BASE_LEVEL)
    expect(width(lastView())).toBeCloseTo(reach(256), 6)

    // each step eases, then commits its zoom, which re-renders the button
    const zoomIn = screen.getByRole<HTMLButtonElement>('button', { name: 'Zoom in' })
    const settled = [DEFAULT_VISIBLE_METERS]
    for (let steps = 0; !zoomIn.disabled && steps < 10; steps++) {
      const before = loadZoom()
      fireEvent.click(zoomIn)
      act(() => vi.advanceTimersByTime(300))
      expect(loadZoom()).toBeLessThan(before)
      settled.push(loadZoom())
    }
    expect(zoomIn.disabled).toBe(true)
    // 64 m over 240 px is 60 px a parcel, two levels finer
    expect(lastView()?.pxPerParcel).toBe(60)
    expect(levelFor(60)).toBe(DETAIL_BASE_LEVEL + 2)
    expect(width(lastView())).toBeCloseTo(reach(64), 6)
    // an ease asks for nothing on its way: every view is one a step settled on
    const settledPx = settled.map((meters) => (240 / meters) * 16)
    for (const view of detail.state.views) {
      if (view != null) expect(settledPx).toContain(view.pxPerParcel)
    }
  })

  it('pressed again while it eases, commits one zoom and asks for no level on the way', async () => {
    // the frame clock is fake, so the second press lands at a known point of the first ease
    installFrameClock()
    // 150 m is 25.6 px a parcel, the base level
    saveZoom(150)
    await renderMinimap()
    act(() => vi.advanceTimersByTime(100))
    expect(lastView()?.pxPerParcel).toBe(25.6)
    detail.state.views = []
    zooms.length = 0

    const zoomIn = screen.getByRole<HTMLButtonElement>('button', { name: 'Zoom in' })
    fireEvent.click(zoomIn)
    act(() => vi.advanceTimersByTime(80))
    // the first ease, which would settle on 100 m, stands about two fifths of the way there
    fireEvent.click(zoomIn)
    act(() => vi.advanceTimersByTime(1000))
    // the second press carries on from where it stood, alone: one zoom past 100 m, a level finer
    expect(zooms).toHaveLength(1)
    expect(zooms[0]).toBeGreaterThan(80)
    expect(zooms[0]).toBeLessThan(100)
    const settledPx = (240 / zooms[0]) * 16
    expect(levelFor(settledPx)).toBe(DETAIL_BASE_LEVEL + 1)
    expect(lastView()?.pxPerParcel).toBe(settledPx)
    for (const view of detail.state.views) {
      if (view != null) expect(view.pxPerParcel).toBe(settledPx)
    }
  })

  it('asks for the square the map shows: its diagonal only while the map turns', async () => {
    saveRotation('camera')
    await renderMinimap()
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(15))
    expect(width(lastView())).toBeCloseTo(reach(256, true), 6)
  })

  it("counts the screen's pixels, and keeps up with the HUD's scale and the pixel ratio", async () => {
    // the minimap's 240 layout px drawn at half size (--ui-scale 0.5) on a 2× screen
    let onScreen = 120
    layOut(
      () => 240,
      () => onScreen
    )
    setPixelRatio(2)
    saveZoom(MIN_VISIBLE_METERS)
    await renderMinimap()
    // 60 CSS px a parcel, × 0.5 × 2
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(60))
    // The layer draws imagery half a parcel right of and above its atlas place, and the player
    // half a parcel left of and below its own: the player at the world origin stands at (-1, -1)
    // of the tiles' parcel grid.
    expect(centre(lastView()!).x).toBeCloseTo(-1, 9)
    expect(centre(lastView()!).y).toBeCloseTo(-1, 9)

    // the HUD's scale grows to 1: measured again once its signal fires
    onScreen = 240
    act(() => notifyHudScaleSubscribers())
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(120))
    expect(levelFor(120)).toBe(DETAIL_BASE_LEVEL + 3)

    // the window moves to a 1× screen, which fires no event: read on the next frame
    setPixelRatio(1)
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(60))
  })

  it('mounted before it is laid out, asks for nothing until it is, then at the HUD scale', async () => {
    installFrameClock()
    // a hidden ancestor: no width yet
    let laidOut = 0
    layOut(
      () => laidOut,
      () => laidOut / 2
    )
    setPixelRatio(1)
    saveZoom(MIN_VISIBLE_METERS)
    await renderMinimap()
    act(() => vi.advanceTimersByTime(200))
    expect(detail.state.views.filter((view) => view != null)).toEqual([])

    // shown at --ui-scale 0.5, with no HUD scale signal
    laidOut = 240
    act(() => vi.advanceTimersByTime(50))
    expect(lastView()?.pxPerParcel).toBe(30)
  })

  it('re-renders its detail tiles alone as the player walks out of the view they were asked for', async () => {
    installFrameClock()
    saveZoom(MIN_VISIBLE_METERS)
    const session = fakeSession()
    await renderMinimap(session)
    act(() => vi.advanceTimersByTime(100))
    expect(centre(lastView()!).x).toBeCloseTo(-1, 9)
    const reports = detail.state.views.length
    renders.count = 0

    // four parcels on: out of the last view, on the same base chunk
    session.minimap.pose.current = { ...session.minimap.pose.current, x: 64 }
    act(() => vi.advanceTimersByTime(100))
    expect(detail.state.views).toHaveLength(reports + 1)
    expect(centre(lastView()!).x).toBeCloseTo(3, 9)
    expect(renders.count).toBe(0)
  })

  it('switched to another style and back after a teleport, asks for no tiles around where it was', async () => {
    saveZoom(MIN_VISIBLE_METERS)
    const session = fakeSession()
    await renderMinimap(session)
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(60))
    expect(centre(lastView()!).x).toBeCloseTo(-1, 9)

    fireEvent.click(screen.getByRole('button', { name: 'Minimap settings' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Minimap settings' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Parcel atlas' }))
    session.minimap.pose.current = { ...session.minimap.pose.current, x: 800, z: 800 }
    const back = detail.state.views.length
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Satellite' }))
    await waitFor(() => expect(detail.state.views.slice(back).some((view) => view != null)).toBe(true))
    for (const view of detail.state.views.slice(back)) {
      if (view != null) expect(centre(view)).toEqual({ x: expect.closeTo(49, 9), y: expect.closeTo(49, 9) })
    }
  })

  it('back in Genesis City from a world, asks for no tiles around where it was', async () => {
    installFrameClock()
    saveZoom(MIN_VISIBLE_METERS)
    const session = fakeSession()
    const at = (minimap: typeof session.minimap): React.JSX.Element => <Minimap minimap={minimap} map={session.map} sceneTitle="Genesis Plaza" setEngineViewport={vi.fn()} />
    const { rerender } = await renderSettled(at(session.minimap))
    act(() => vi.advanceTimersByTime(100))
    expect(centre(lastView()!).x).toBeCloseTo(-1, 9)

    rerender(at({ ...session.minimap, satelliteView: null }))
    act(() => vi.advanceTimersByTime(100))
    expect(lastView()).toBeNull()
    session.minimap.pose.current = { ...session.minimap.pose.current, x: 800, z: 800 }
    const back = detail.state.views.length
    rerender(at(session.minimap))
    act(() => vi.advanceTimersByTime(100))
    expect(detail.state.views.slice(back).some((view) => view != null)).toBe(true)
    for (const view of detail.state.views.slice(back)) {
      if (view != null) expect(centre(view)).toEqual({ x: expect.closeTo(49, 9), y: expect.closeTo(49, 9) })
    }
  })

  it('reopened after a teleport, asks for no tiles around where it was', async () => {
    saveZoom(MIN_VISIBLE_METERS)
    const session = fakeSession()
    await renderMinimap(session)
    await waitFor(() => expect(lastView()?.pxPerParcel).toBe(60))
    expect(centre(lastView()!).x).toBeCloseTo(-1, 9)

    fireEvent.click(screen.getByRole('button', { name: 'Collapse minimap' }))
    session.minimap.pose.current = { ...session.minimap.pose.current, x: 800, z: 800 }
    const reopened = detail.state.views.length
    fireEvent.click(screen.getByRole('button', { name: 'Expand minimap' }))
    await waitFor(() => expect(detail.state.views.slice(reopened).some((view) => view != null)).toBe(true))
    // 800 m is parcel 50, at 49 of the tiles' grid (see above)
    for (const view of detail.state.views.slice(reopened)) {
      if (view != null) expect(centre(view)).toEqual({ x: expect.closeTo(49, 9), y: expect.closeTo(49, 9) })
    }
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

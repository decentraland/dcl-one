// DOMAIN: when the minimap draws Genesis City's imagery. A Genesis City realm that advertises a satellite map does; a World,
// a project being developed and a node that advertises none keep the engine's own view, whatever else the report says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, waitFor } from '@testing-library/react'
import { GENESIS_SATELLITE_VIEW } from '@explorer-core/features/map/atlas'
import { TILE_BASE_URL } from '@explorer-core/features/map/satellitePyramid'
import { Minimap } from '../../features/minimap/Minimap'
import { fakeSession, renderSettled } from '../harness'

// the tile store has nothing to read: what is drawn is the base chunks alone
const noTiles = vi.hoisted(() => [] as const)
vi.mock('@explorer-core/features/map/satelliteTiles', async (original) => ({
  ...await original<typeof import('@explorer-core/features/map/satelliteTiles')>(),
  satelliteDetailForHost: () => ({ setView: () => undefined, subscribe: () => () => undefined, getSnapshot: () => noTiles })
}))
vi.mock('@explorer-core/features/map/mapApi', async (original) => ({
  ...await original<typeof import('@explorer-core/features/map/mapApi')>(),
  fetchPlaceAt: vi.fn(async () => null),
  fetchLiveEvents: vi.fn(async () => []),
  fetchPoiParcels: vi.fn(async () => []),
  fetchPeers: vi.fn(async () => [])
}))

beforeEach(() => {
  localStorage.clear()
  // the minimap laid out 240 px across, which jsdom never does
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ x: 0, y: 0, top: 0, left: 0, width: 240, height: 240, right: 240, bottom: 240, toJSON: () => ({}) }) as DOMRect
  )
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const chunkImages = (container: HTMLElement): string[] =>
  Array.from(container.querySelectorAll('img'))
    .map((img) => img.getAttribute('src') ?? '')
    .filter((src) => src.startsWith(TILE_BASE_URL))

async function renderMinimap(over: Partial<ReturnType<typeof fakeSession>['minimap']>): Promise<HTMLElement> {
  const session = fakeSession()
  session.minimap = { ...session.minimap, ...over }
  const { container } = await renderSettled(<Minimap minimap={session.minimap} map={session.map} sceneTitle="Genesis Plaza" setEngineViewport={vi.fn()} />)
  return container
}

describe('the minimap imagery', () => {
  it.each([
    ['a city that advertises a satellite map', { realmKind: 'genesisCity' as const, satelliteView: GENESIS_SATELLITE_VIEW }],
    ['a realm of an engine that reports no kind but advertises Genesis City\'s map', { satelliteView: GENESIS_SATELLITE_VIEW }]
  ])('is drawn in %s', async (_name, report) => {
    const container = await renderMinimap(report)
    await waitFor(() => expect(chunkImages(container).length).toBeGreaterThan(0))
  })

  it.each([
    ['a world that advertises Genesis City\'s map', { realmKind: 'world' as const, satelliteView: GENESIS_SATELLITE_VIEW }],
    ['a project being developed', { realmKind: 'local' as const, satelliteView: GENESIS_SATELLITE_VIEW }],
    ['a city that advertises no map, as island and journey nodes do', { realmKind: 'genesisCity' as const, satelliteView: null }],
    ['a realm that reports no kind and advertises no map', { satelliteView: null }]
  ])('is not drawn in %s', async (_name, report) => {
    const container = await renderMinimap(report)
    expect(chunkImages(container)).toEqual([])
  })
})

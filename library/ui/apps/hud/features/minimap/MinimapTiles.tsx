// The minimap's DOM map layer: the imagery for the `satellite` and `parcel` styles, laid out
// in atlas px (see ../map/atlas.ts) at a fixed base scale.
//
// Nothing here reacts to the player moving or the zoom changing — the parent applies both as
// CSS transforms, so this only re-renders when the *set* of tiles changes: crossing a chunk
// boundary (every 40 parcels for satellite, every 16 for parcel), the view the parent reports to
// the satellite detail leaving its last report or changing level, or a newer satellite tile
// arriving.

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  DETAIL_BASE_LEVEL,
  ORIGIN_X,
  ORIGIN_Y,
  PARCELS_PER_TILE,
  PARCEL_METERS,
  atlasPx,
  tileRect,
  tileUrl,
  type Chunk,
  type ParcelRect,
  type ParcelTile
} from '@explorer-core/features/map/atlas'
import { layerBox } from '@explorer-core/features/minimap/minimapLayers'
import { useOptionalSession } from '../session/SessionContext'
import { satelliteDetailForHost, type DetailView } from '@explorer-core/features/map/satelliteTiles'
import styles from './Minimap.module.css'

/** The parcel-space rect the chunks cover together, or null when there are none. */
function chunksRect(chunks: readonly Chunk[]): ParcelRect | null {
  if (chunks.length === 0) return null
  const cols = chunks.map((c) => c.col)
  const rows = chunks.map((c) => c.row)
  return {
    xMin: ORIGIN_X + Math.min(...cols) * PARCELS_PER_TILE,
    xMax: ORIGIN_X + (Math.max(...cols) + 1) * PARCELS_PER_TILE,
    yMin: ORIGIN_Y - (Math.max(...rows) + 1) * PARCELS_PER_TILE,
    yMax: ORIGIN_Y - Math.min(...rows) * PARCELS_PER_TILE
  }
}

/**
 * Px per parcel the layer is laid out at. Chosen so the widest zoom only ever downscales and
 * the closest zoom barely upscales — matching the effective max resolution MapPage reaches at
 * full zoom, so both surfaces ask the tile source for the same level of detail.
 */
export const BASE_PX_PER_PARCEL = 32

/** A parcel-space rect's image in the layer. */
function LayerImage({ rect, src }: { rect: ParcelRect; src: string }): React.JSX.Element {
  const box = layerBox(rect, BASE_PX_PER_PARCEL)
  return <img className={styles.tile} src={src} alt="" draggable={false} width={box.size} height={box.size} style={{ left: box.left, top: box.top }} />
}

/**
 * The base chunks, covered once loaded by the satellite pyramid's tiles for `detail`, the view
 * the minimap measures: the parcels it shows and its device px per parcel, so a closer zoom asks
 * for a finer level as the full map does. Until it measures, the level-3 tile of each chunk. The
 * chunks, and a coarser tile, stay visible while the browser loads a finer one.
 */
export function SatelliteTiles({ chunks, detail }: { chunks: Chunk[]; detail: DetailView | null }): React.JSX.Element {
  const reader = useOptionalSession()?.fetchSatelliteTile
  const store = useMemo(() => satelliteDetailForHost(reader), [reader])
  useEffect(() => () => store.setView(null), [store])
  const rect = useMemo(() => chunksRect(chunks), [chunks])
  // no px per parcel: the store plans level 3, one tile per chunk
  const view = useMemo(() => detail ?? (rect == null ? null : { rect, pxPerParcel: 0 }), [detail, rect])
  useEffect(() => {
    store.setView(view)
  }, [store, view])
  const newer = useSyncExternalStore(store.subscribe, store.getSnapshot)
  return (
    <>
      {chunks.map(({ col, row }) => (
        <LayerImage key={`${col},${row}`} rect={tileRect({ level: DETAIL_BASE_LEVEL, i: col, j: row })} src={tileUrl(col, row)} />
      ))}
      {newer.map((t) => (
        <LayerImage key={t.key} rect={t.rect} src={t.url} />
      ))}
    </>
  )
}

export function ParcelTiles({ tile }: { tile: ParcelTile }): React.JSX.Element {
  // The image spans `meters` square around its centre. Its top-left is the corner at minimum
  // x and *maximum* z, because atlas y grows downward while world z grows upward.
  const half = tile.meters / 2
  const topLeft = atlasPx(tile.centerX - half, tile.centerZ + half, BASE_PX_PER_PARCEL)
  const px = (tile.meters / PARCEL_METERS) * BASE_PX_PER_PARCEL
  return (
    <img
      className={styles.tile}
      src={tile.url}
      alt=""
      draggable={false}
      width={px}
      height={px}
      style={{ left: topLeft.x, top: topLeft.y }}
    />
  )
}

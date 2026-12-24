// The minimap's DOM map layer: the imagery for the `satellite` and `parcel` styles, laid out
// in atlas px (see ../map/atlas.ts) at a fixed base scale.
//
// Nothing here reacts to the player moving or the zoom changing — the parent applies both as
// CSS transforms, so this only re-renders when the *set* of tiles changes: crossing a chunk
// boundary (every 40 parcels for satellite, every 16 for parcel), and for satellite, on its own
// without the parent, the reported view leaving the last one or changing level, or a newer tile
// arriving.

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { DETAIL_BASE_LEVEL, PARCEL_METERS, atlasPx, baseChunkUrl, tileRect, type Chunk, type ParcelRect, type ParcelTile } from '@explorer-core/features/map/atlas'
import { layerBox } from '@explorer-core/features/minimap/minimapLayers'
import { useOptionalSession } from '../session/SessionContext'
import { satelliteDetailForHost } from '@explorer-core/features/map/satelliteTiles'
import { useBaseChunkSource } from '../map/useBaseChunkSource'
import type { MapCamera } from '../map/useMapCamera'
import styles from './Minimap.module.css'

/**
 * Layout px per parcel the layer is laid out at, before the zoom's scale: positions only. The
 * level of satellite detail follows the device px a parcel covers on screen (see `SatelliteTiles`).
 */
export const LAYER_PX_PER_PARCEL = 32

/** A parcel-space rect's image in the layer. */
function LayerImage({ rect, src }: { rect: ParcelRect; src: string }): React.JSX.Element {
  const box = layerBox(rect, LAYER_PX_PER_PARCEL)
  return <img className={styles.tile} src={src} alt="" draggable={false} width={box.size} height={box.size} style={{ left: box.left, top: box.top }} />
}

/**
 * The base chunks, covered once loaded by the satellite pyramid's tiles for `detail`, the view
 * the minimap reports: the parcels it shows and its device px per parcel, so a closer zoom asks
 * for a finer level as the full map does. Until it reports, no tiles. The store plans one level:
 * while a finer tile loads, the area shows a coarser tile it already holds, else the base chunk.
 */
export function SatelliteTiles({ chunks, detail }: { chunks: Chunk[]; detail: MapCamera['detail'] }): React.JSX.Element {
  const reader = useOptionalSession()?.fetchSatelliteTile
  const store = useMemo(() => satelliteDetailForHost(reader), [reader])
  const baseSource = useBaseChunkSource()
  const view = useSyncExternalStore(detail.subscribe, detail.getSnapshot)
  useEffect(() => () => store.setView(null), [store])
  useEffect(() => {
    store.setView(view)
  }, [store, view])
  const newer = useSyncExternalStore(store.subscribe, store.getSnapshot)
  return (
    <>
      {baseSource.ready && chunks.map(({ col, row }) => (
        <LayerImage
          key={`${col},${row}`}
          rect={tileRect({ level: DETAIL_BASE_LEVEL, i: col, j: row })}
          src={baseChunkUrl(col, row, baseSource.prefix)}
        />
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
  const topLeft = atlasPx(tile.centerX - half, tile.centerZ + half, LAYER_PX_PER_PARCEL)
  const px = (tile.meters / PARCEL_METERS) * LAYER_PX_PER_PARCEL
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

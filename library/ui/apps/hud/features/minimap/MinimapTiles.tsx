
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { ORIGIN_X, ORIGIN_Y, PARCELS_PER_TILE, PARCEL_METERS, atlasPx, tileUrl, type Chunk, type ParcelRect, type ParcelTile } from '@explorer-core/features/map/atlas'
import { SatelliteDetail, type DetailTile } from '@explorer-core/features/map/satelliteTiles'
import styles from './Minimap.module.css'

const NO_TILES: readonly DetailTile[] = []
const noTiles = (): readonly DetailTile[] => NO_TILES
const noSubscribe = (): (() => void) => () => {}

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

/** Px per parcel. The widest zoom only downscales and the closest barely upscales, matching MapPage. */
export const BASE_PX_PER_PARCEL = 32

export function SatelliteTiles({ chunks, fetchTile }: { chunks: Chunk[]; fetchTile?: (path: string) => Promise<string | null> }): React.JSX.Element {
  const tilePx = PARCELS_PER_TILE * BASE_PX_PER_PARCEL
  const half_a_parcel = BASE_PX_PER_PARCEL / 2
  const store = useMemo(() => (fetchTile == null ? null : new SatelliteDetail({ fetchTile })), [fetchTile])
  useEffect(() => () => store?.dispose(), [store])
  const rect = useMemo(() => chunksRect(chunks), [chunks])
  useEffect(() => store?.setView(rect == null ? null : { rect, pxPerParcel: 0 }), [store, rect])
  const newer = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? noTiles)
  const place = (col: number, row: number): React.CSSProperties => ({ left: col * tilePx + half_a_parcel, top: row * tilePx - half_a_parcel })
  return (
    <>
      {chunks.map(({ col, row }) => (
        <img
          key={`${col},${row}`}
          className={styles.tile}
          src={tileUrl(col, row)}
          alt=""
          draggable={false}
          width={tilePx}
          height={tilePx}
          style={place(col, row)}
        />
      ))}
      {newer.map((t) => (
        <img
          key={t.key}
          className={styles.tile}
          src={t.url}
          alt=""
          draggable={false}
          width={tilePx}
          height={tilePx}
          style={place((t.rect.xMin - ORIGIN_X) / PARCELS_PER_TILE, (ORIGIN_Y - t.rect.yMax) / PARCELS_PER_TILE)}
        />
      ))}
    </>
  )
}

export function ParcelTiles({ tile }: { tile: ParcelTile }): React.JSX.Element {
  // The image spans `meters` square around its centre. Its top-left is min x and max z, since atlas y grows downward.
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

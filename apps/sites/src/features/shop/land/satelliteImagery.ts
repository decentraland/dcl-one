// The satellite photos under the Shop's LAND map: the capture the in-world map shows, served as JPEG by
// the node at `/satellite-maps`, one image per tile of the pyramid. explorer-core's atlas plans the tiles a
// view needs and names their paths; this module places them on the Shop's grid for `InteractiveParcelMap`.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  DETAIL_BASE_LEVEL,
  parseSatelliteManifest,
  planDetail,
  satelliteTilePath,
  tileKey,
  tileParcels,
  tileRange,
  tileRect,
  type ParcelRect,
  type SatelliteManifest,
  type TileId,
} from "@explorer-core/features/map/satellitePyramid";
import type { MapImage, MapViewport } from "@dcl/one-ui";
import { GRID_PARCELS } from "@shop/land/atlas";
import { serviceHref } from "@web-core/catalyst/client";

// The Shop's grid: x from -170 east, y from 169 south, one cell per parcel.
const GRID_MIN = -170;
const GRID_MAX = GRID_MIN + GRID_PARCELS - 1;
/**
 * How many times the screen's pixels a tile level is chosen for (`planDetail`): one level sharper than an exact match,
 * because the captures are compressed (ETC1S) and look soft drawn one image pixel to one screen pixel.
 */
const SHARPEN = 2;
/** The node re-reads the upstream manifest at most this often; asking it more often gains nothing. */
const MANIFEST_POLL_MS = 5 * 60_000;

/** A view's parcels as explorer-core's parcel-space rect, where parcel (x, y) spans [x - 1, x] × [y - 1, y]. */
export function viewRect(view: MapViewport): ParcelRect {
  return { xMin: view.nw.x - 1, xMax: view.se.x, yMin: view.se.y - 1, yMax: view.nw.y };
}

/** A tile as an image over the Shop's grid, or null when its section has no capture. */
export function tileImage(manifest: SatelliteManifest, base: string, tile: TileId): MapImage | null {
  const path = satelliteTilePath(manifest, tile);
  if (path === null) return null;
  const rect = tileRect(tile);
  return {
    key: tileKey(tile),
    url: `${base}/${path.replace(/\.ktx2$/, ".jpg")}`,
    left: rect.xMin + 1 - GRID_MIN,
    top: GRID_MAX - rect.yMax,
    size: tileParcels(tile.level),
  };
}

/** Every tile of `level` the rect overlaps; none when it lies outside the grid. */
function tilesOf(rect: ParcelRect, level: number): TileId[] {
  const range = tileRange(rect, level);
  const tiles: TileId[] = [];
  if (range === null) return tiles;
  for (let j = range.j0; j <= range.j1; j++) for (let i = range.i0; i <= range.i1; i++) tiles.push({ level, i, j });
  return tiles;
}

/**
 * The images a view needs, coarsest first: every level-3 tile in view (64 at most, the whole city), then the tiles of
 * the level its sharpness asks for (`planDetail`), so the coarse ones fill any tile still loading. Unlike the in-world
 * map, which keeps older base images at the edges of a wide view, the Shop has only these tiles over its atlas.
 */
export function satelliteImages(manifest: SatelliteManifest, base: string, view: MapViewport, devicePxPerParcel: number): MapImage[] {
  const rect = viewRect(view);
  const detail = planDetail(rect, devicePxPerParcel * SHARPEN);
  const tiles = [...tilesOf(rect, DETAIL_BASE_LEVEL), ...(detail.level > DETAIL_BASE_LEVEL ? detail.tiles : [])];
  const images: MapImage[] = [];
  for (const tile of tiles) {
    const image = tileImage(manifest, base, tile);
    if (image) images.push(image);
  }
  return images;
}

/** The capture versions the node serves, or null when it serves no satellite tiles (a 404, or no section). */
export async function readSatelliteManifest(base: string, signal?: AbortSignal): Promise<SatelliteManifest | null> {
  const res = await fetch(`${base}/manifest.json`, { signal });
  if (!res.ok) return null;
  const manifest = parseSatelliteManifest(await res.json());
  return manifest && manifest.size > 0 ? manifest : null;
}

/**
 * `InteractiveParcelMap`'s `imagery` for the node's satellite tiles, or undefined while the manifest is unknown and
 * when the node serves none: the map then shows the atlas alone. Needs a TanStack Query client above it.
 */
export function useSatelliteImagery(): ((view: MapViewport, devicePxPerParcel: number) => readonly MapImage[]) | undefined {
  const base = serviceHref("satelliteMaps");
  const { data: manifest } = useQuery({
    queryKey: ["satellite-maps", "manifest", base],
    queryFn: ({ signal }) => readSatelliteManifest(base, signal),
    staleTime: MANIFEST_POLL_MS,
    refetchInterval: MANIFEST_POLL_MS,
    retry: false,
  });
  return useMemo(() => (manifest ? (view: MapViewport, px: number) => satelliteImages(manifest, base, view, px) : undefined), [manifest, base]);
}

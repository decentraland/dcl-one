// The satellite photos under the Shop's LAND map: the capture the in-world map shows, served as JPEG by
// the node at `/satellite-maps`, one image per tile of the pyramid. explorer-core's atlas plans the tiles a
// view needs and names their paths; this module places them on the Shop's grid for `InteractiveParcelMap`.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  DETAIL_BASE_LEVEL,
  levelFor,
  ORIGIN_X,
  ORIGIN_Y,
  parseSatelliteManifest,
  planDetail,
  satelliteTilePath,
  SPAN,
  tileParcels,
  tileRange,
  tileRect,
  type ParcelRect,
  type SatelliteManifest,
  type TileId,
} from "@explorer-core/features/map/satellitePyramid";
import type { MapImage, MapViewport, ShopLandAerialShot } from "@dcl/one-ui";
import { GRID_PARCELS } from "@shop/land/atlas";
import type { Coord } from "@shop/land/tiles";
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

/**
 * The capture versions the node serves, or null when it serves no satellite tiles (a 404, or a manifest with no
 * section). Any other failure throws, an answer that is not a manifest included, so a manifest already read stays in
 * use (TanStack Query keeps its data) until the next read. A body the reader does not want is cancelled, not left
 * open: the manifest is polled for as long as the page stays open.
 */
export async function readSatelliteManifest(base: string, signal?: AbortSignal): Promise<SatelliteManifest | null> {
  const res = await fetch(`${base}/manifest.json`, { signal });
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${base}/manifest.json answered ${res.status}`);
  }
  const manifest = parseSatelliteManifest(await res.json());
  if (manifest === null) throw new Error(`${base}/manifest.json is not a satellite manifest`);
  return manifest.size > 0 ? manifest : null;
}

/** The node's satellite tiles: their manifest and where they are served, or null while unknown and when there are none. */
export function useSatelliteManifest(): { manifest: SatelliteManifest; base: string } | null {
  const base = serviceHref("satelliteMaps");
  const { data: manifest } = useQuery({
    queryKey: ["satellite-maps", "manifest", base],
    queryFn: ({ signal }) => readSatelliteManifest(base, signal),
    staleTime: MANIFEST_POLL_MS,
    refetchInterval: MANIFEST_POLL_MS,
    // a failed first read is tried again soon (TanStack's growing delay), not after the next poll
    retry: 2,
  });
  return useMemo(() => (manifest ? { manifest, base } : null), [manifest, base]);
}

/**
 * `InteractiveParcelMap`'s `imagery` for the node's satellite tiles, or undefined while the manifest is unknown and
 * when the node serves none: the map then shows the atlas alone. Needs a TanStack Query client above it.
 */
export function useSatelliteImagery(): ((view: MapViewport, devicePxPerParcel: number) => readonly MapImage[]) | undefined {
  const source = useSatelliteManifest();
  return useMemo(() => (source ? (view: MapViewport, px: number) => satelliteImages(source.manifest, source.base, view, px) : undefined), [source]);
}

// The drone shot over a LAND card (`ShopLandAerial`). A card's artwork is 188px tall and 220 to 420px wide (a narrower
// card keeps its map): the shot is planned as wide as the widest, and its middle, where the LAND is, fits the
// narrowest even once the shot has pushed in.
const CARD_HEIGHT_PX = 188;
const SHOT_ASPECT = 420 / 188;
const NARROWEST_ASPECT = 220 / 188;
/** The shot's height in parcels at least, and the room it leaves around the LAND. */
const SHOT_MIN_HEIGHT = 3;
const SHOT_MARGIN = 1.2;
/** How far the shot zooms in while hovered (ShopLandAerial.module.css). */
const SHOT_ZOOM = 1.12;
/** Past this level a card shows little more and loads much more. */
const SHOT_MAX_LEVEL = 7;

/**
 * The drone shot of the LAND made of `parcels`, for a screen of `devicePixelRatio`: centred on the LAND with room
 * around it, at the level that stays sharp through the zoom. Null when part of it has no capture.
 */
export function landAerial(manifest: SatelliteManifest, base: string, parcels: readonly Coord[], devicePixelRatio: number): ShopLandAerialShot | null {
  if (!parcels.length) return null;
  const xs = parcels.map((p) => p.x);
  const ys = parcels.map((p) => p.y);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  // the push in shows 1 / SHOT_ZOOM of the shot each way at its end
  const height = Math.max(
    SHOT_MIN_HEIGHT,
    (maxY - minY + 1 + 2 * SHOT_MARGIN) * SHOT_ZOOM,
    ((maxX - minX + 1 + 2 * SHOT_MARGIN) * SHOT_ZOOM) / NARROWEST_ASPECT,
  );
  const width = height * SHOT_ASPECT;
  // parcel space: parcel (x, y) spans [x - 1, x] × [y - 1, y]
  const cx = (minX - 1 + maxX) / 2;
  const cy = (minY - 1 + maxY) / 2;
  const rect = { xMin: cx - width / 2, xMax: cx + width / 2, yMin: cy - height / 2, yMax: cy + height / 2 };
  // a shot reaching past the captured city would show a strip of map: a LAND that close to the edge keeps its map
  if (rect.xMin < ORIGIN_X || rect.xMax > ORIGIN_X + SPAN || rect.yMax > ORIGIN_Y || rect.yMin < ORIGIN_Y - SPAN) return null;
  const level = Math.min(SHOT_MAX_LEVEL, levelFor((CARD_HEIGHT_PX / height) * devicePixelRatio * SHOT_ZOOM * SHARPEN));
  const tiles: ShopLandAerialShot["tiles"][number][] = [];
  for (const tile of tilesOf(rect, level)) {
    const path = satelliteTilePath(manifest, tile);
    if (path === null) return null;
    const r = tileRect(tile);
    tiles.push({ url: `${base}/${path.replace(/\.ktx2$/, ".jpg")}`, left: r.xMin - rect.xMin, top: rect.yMax - r.yMax, size: tileParcels(tile.level) });
  }
  if (!tiles.length) return null;
  return { width, height, tiles, parcels: parcels.map((p) => ({ left: p.x - 1 - rect.xMin, top: rect.yMax - p.y })) };
}

/** {@link landAerial} for this screen, once the node's manifest is known. Needs a TanStack Query client above it. */
export function useLandAerial(parcels: readonly Coord[]): ShopLandAerialShot | undefined {
  const source = useSatelliteManifest();
  const key = parcels.map((p) => `${p.x},${p.y}`).join(";");
  return useMemo(
    () => (source && typeof window !== "undefined" ? (landAerial(source.manifest, source.base, parcels, window.devicePixelRatio || 1) ?? undefined) : undefined),
    // the parcels by value: a host may build a new array each render
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [source, key],
  );
}

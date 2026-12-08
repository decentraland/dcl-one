// from: marketplace@f3956826:webapp/src/modules/tile/sagas.ts, webapp/src/modules/tile/reducer.ts,
// webapp/src/modules/vendor/decentraland/land/api.ts, webapp/src/components/Atlas/Atlas.utils.ts,
// webapp/src/components/AssetBrowse/MapBrowse/utils.ts, webapp/src/modules/nft/estate/utils.ts (getSelection, getCenter)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.

export type TileKind = "owned" | "unowned" | "road" | "plaza" | "district";

export type LandTile = {
  id: string;
  x: number;
  y: number;
  kind: TileKind;
  top: boolean;
  left: boolean;
  topLeft: boolean;
  owner: string | null;
  name: string | null;
  estateId: string | null;
  price: number | null;
  rentalPricePerDay: string | null;
};

export type Tiles = Record<string, LandTile>;

const LEGACY_KIND: Record<number, TileKind> = { 5: "district", 7: "road", 8: "plaza", 9: "owned", 10: "owned", 11: "unowned" };

type LegacyTile = {
  type?: number;
  x?: number;
  y?: number;
  top?: number | boolean;
  left?: number | boolean;
  topLeft?: number | boolean;
  owner?: string;
  name?: string;
  estate_id?: string;
  price?: number;
  rentalPricePerDay?: string;
};

export const coordsId = (x: number | string, y: number | string) => `${x},${y}`;

export function parseLegacyTile(id: string, raw: unknown): LandTile | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as LegacyTile;
  const [xs, ys] = id.split(",");
  const x = typeof t.x === "number" ? t.x : Number(xs);
  const y = typeof t.y === "number" ? t.y : Number(ys);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
  const kind = LEGACY_KIND[t.type ?? 11] ?? "unowned";
  const price = typeof t.price === "number" && Number.isFinite(t.price) && t.price > 0 ? t.price : null;
  const rent = typeof t.rentalPricePerDay === "string" && /^[0-9]+$/.test(t.rentalPricePerDay) && t.rentalPricePerDay !== "0" ? t.rentalPricePerDay : null;
  return {
    id: coordsId(x, y),
    x,
    y,
    kind,
    top: !!t.top,
    left: !!t.left,
    topLeft: !!t.topLeft,
    owner: typeof t.owner === "string" && t.owner ? t.owner.toLowerCase() : null,
    name: typeof t.name === "string" && t.name ? t.name : null,
    estateId: typeof t.estate_id === "string" && t.estate_id ? t.estate_id : null,
    price,
    rentalPricePerDay: rent,
  };
}

export function tilesByEstateId(tiles: Tiles): Record<string, LandTile[]> {
  // No prototype: an estate id such as "constructor" is a key like any other.
  const out: Record<string, LandTile[]> = Object.create(null);
  for (const tile of Object.values(tiles)) {
    if (!tile.estateId) continue;
    (out[tile.estateId] ??= []).push(tile);
  }
  return out;
}

export type Coord = { x: number; y: number };

const manhattan = (a: Coord, b: Coord) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

export function nearestTile(from: Coord, coords: readonly Coord[]): Coord | undefined {
  let best: Coord | undefined;
  let bestDistance = Infinity;
  for (const c of coords) {
    const d = manhattan(from, c);
    if (d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  return best;
}

// Highlight a coordinate in `selection`. An indexed estate selection expands to the centre's estate id unless `strict`.
export function isTileInSelection(selection: ReadonlySet<string>, tiles: Tiles | null, x: number, y: number, isEstate: boolean, strict: boolean): boolean {
  if (selection.has(coordsId(x, y))) return true;
  if (strict || !tiles) return false;
  const first = selection.values().next().value as string | undefined;
  if (!first) return false;
  const center = tiles[first];
  const tile = tiles[coordsId(x, y)];
  return !!(center && tile && center.estateId && tile.estateId && center.estateId === tile.estateId && isEstate);
}

export function selectionCenter(selection: readonly Coord[]): Coord {
  if (selection.length === 0) return { x: 0, y: 0 };
  const xs = [...new Set(selection.map((c) => c.x))].sort((a, b) => a - b);
  const ys = [...new Set(selection.map((c) => c.y))].sort((a, b) => a - b);
  return { x: xs[(xs.length / 2) | 0]!, y: ys[(ys.length / 2) | 0]! };
}

export function decodeLandTokenId(tokenId: string | bigint): Coord {
  const id = BigInt(tokenId);
  const mask = (1n << 128n) - 1n;
  const signed = (half: bigint) => Number(BigInt.asIntN(128, half));
  return { x: signed((id >> 128n) & mask), y: signed(id & mask) };
}

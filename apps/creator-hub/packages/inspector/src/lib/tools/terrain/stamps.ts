import type { Coords, TerrainField } from './field';
import type { GreyImage } from './generate';
import { greyAt } from './generate';
import { msg } from '../../i18n';

/**
 * Brush stamps: a height shape pressed into the ground at once, scaled to the brush,
 * turned and as high as the brush's height. The built-in shapes are drawn here in code;
 * a creator's own are greyscale images kept with the terrain's source files.
 */

export type StampMode = 'raise' | 'lower' | 'raise-to';
export const STAMP_MODES: StampMode[] = ['raise', 'lower', 'raise-to'];

export const STAMP_PRESETS = [
  { id: 'hill', name: msg('Hill') },
  { id: 'crater', name: msg('Crater') },
  { id: 'mesa', name: msg('Mesa') },
  { id: 'dune', name: msg('Dune') },
  { id: 'ridge', name: msg('Ridge') },
  { id: 'boulders', name: msg('Boulders') },
] as const;
export type StampPresetId = (typeof STAMP_PRESETS)[number]['id'];

/** Pixels a side of a built-in stamp. */
const PRESET_SIDE = 128;
/** Largest side of a creator's stamp image. */
export const MAX_STAMP_SIDE = 1024;

const smoothstep = (edge0: number, edge1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/** A built-in shape at (u, v) in -1..1, north up; -1..1 (a crater dips below the ground). */
function presetValue(id: StampPresetId, u: number, v: number): number {
  const r = Math.hypot(u, v);
  const angle = Math.atan2(v, u);
  switch (id) {
    case 'hill':
      return Math.max(0, 1 - r * r) ** 1.5;
    case 'crater': {
      const bowl = r < 0.7 ? -(Math.cos((Math.PI * r) / 1.4) ** 2) : 0;
      const rim = 0.45 * Math.exp(-(((r - 0.72) / 0.14) ** 2));
      return bowl + rim;
    }
    case 'mesa': {
      const wobble = r * (1 + 0.07 * Math.sin(5 * angle) + 0.04 * Math.sin(11 * angle + 1));
      return smoothstep(0.78, 0.55, wobble);
    }
    case 'dune': {
      // Gentle on the south (windward) side, steep on the north (lee) side.
      const across = v < 0.25 ? smoothstep(-0.85, 0.25, v) : smoothstep(0.55, 0.25, v);
      return across * Math.max(0, Math.cos((Math.PI * u) / 2)) ** 0.7;
    }
    case 'ridge': {
      const along = Math.max(0, 1 - u * u) ** 0.8;
      const bend = 0.12 * Math.sin(u * 3.1);
      return Math.exp(-(((v - bend) / 0.22) ** 2)) * along;
    }
    case 'boulders': {
      const stones = [
        [-0.35, -0.2, 0.3, 1],
        [0.3, 0.25, 0.26, 0.85],
        [0.15, -0.45, 0.2, 0.7],
        [-0.25, 0.42, 0.18, 0.6],
        [0.5, -0.1, 0.14, 0.5],
      ];
      let h = 0;
      for (const [x, y, size, top] of stones) {
        const d = Math.hypot(u - x, v - y) / size;
        if (d < 1) h = Math.max(h, top * Math.sqrt(1 - d * d));
      }
      return h;
    }
  }
}

const presets = new Map<StampPresetId, GreyImage>();

/** A built-in stamp's shape, drawn once. Its top row is the north edge. */
export function presetStamp(id: StampPresetId): GreyImage {
  let found = presets.get(id);
  if (found) return found;
  const data = new Float32Array(PRESET_SIDE * PRESET_SIDE);
  for (let y = 0; y < PRESET_SIDE; y++) {
    for (let x = 0; x < PRESET_SIDE; x++) {
      const u = (x / (PRESET_SIDE - 1)) * 2 - 1;
      const v = 1 - (y / (PRESET_SIDE - 1)) * 2;
      data[y * PRESET_SIDE + x] = presetValue(id, u, v);
    }
  }
  found = { width: PRESET_SIDE, height: PRESET_SIDE, data };
  presets.set(id, found);
  return found;
}

export const isPresetStamp = (id: string): id is StampPresetId =>
  STAMP_PRESETS.some(p => p.id === id);

export type StampPress = {
  image: GreyImage;
  center: { x: number; z: number };
  /** Metres from the centre to the stamp's side. */
  radius: number;
  /** Radians, anticlockwise seen from above. */
  rotation: number;
  /** Metres a white pixel raises or lowers the ground. */
  height: number;
  mode: StampMode;
  /** `raise-to`: the height the stamp stands on, taken where it is pressed. */
  base: number;
};

/**
 * Press a stamp into the ground. Its square fades out over its outer rim, so no stamp
 * leaves a square edge; `raise-to` only lifts ground below the stamp's top. Returns the
 * parcels whose vertices moved.
 */
export function applyStamp(
  field: TerrainField,
  press: StampPress,
  mask?: (vertex: number) => number,
): Coords[] {
  const { center, radius, rotation, height, mode, image, base } = press;
  const { cellSize } = field;
  const reach = radius * Math.SQRT2;
  const colMin = Math.max(0, Math.floor((center.x - reach - field.xOf(0)) / cellSize));
  const colMax = Math.min(
    field.columns - 1,
    Math.ceil((center.x + reach - field.xOf(0)) / cellSize),
  );
  const rowMin = Math.max(0, Math.floor((center.z - reach - field.zOf(0)) / cellSize));
  const rowMax = Math.min(field.rows - 1, Math.ceil((center.z + reach - field.zOf(0)) / cellSize));
  const cos = Math.cos(-rotation);
  const sin = Math.sin(-rotation);
  let changed: { c0: number; c1: number; r0: number; r1: number } | null = null;
  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const i = field.index(col, row);
      const lock = field.edgeWeights[i] * (mask ? mask(i) : 1);
      if (lock === 0) continue;
      const dx = field.xOf(col) - center.x;
      const dz = field.zOf(row) - center.z;
      const u = (dx * cos - dz * sin) / radius;
      const v = (dx * sin + dz * cos) / radius;
      const window = smoothstep(1, 0.8, Math.hypot(u, v));
      if (window === 0) continue;
      const value = greyAt(image, (u + 1) / 2, (1 - v) / 2) * window * lock;
      const h = field.heights[i];
      let next = h;
      if (mode === 'raise') next = h + height * value;
      else if (mode === 'lower') next = h - height * value;
      else
        next = Math.max(
          h,
          h + (base + height * greyAt(image, (u + 1) / 2, (1 - v) / 2) - h) * window * lock,
        );
      next = Math.min(field.maxHeight, Math.max(0, next));
      if (next === h) continue;
      field.heights[i] = next;
      changed = changed
        ? {
            c0: Math.min(changed.c0, col),
            c1: Math.max(changed.c1, col),
            r0: Math.min(changed.r0, row),
            r1: Math.max(changed.r1, row),
          }
        : { c0: col, c1: col, r0: row, r1: row };
    }
  }
  return changed ? field.parcelsAffectedBy(changed.c0, changed.c1, changed.r0, changed.r1) : [];
}

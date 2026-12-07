import type { Coords, TerrainField } from './field';
import { CELL_SIZE, parcelKey } from './field';

export type BrushKind = 'raise' | 'lower' | 'smooth' | 'flatten' | 'paint';

export type Brush = {
  kind: BrushKind;
  /** Metres. */
  radius: number;
  /** 0..1. */
  strength: number;
  /** The height `flatten` pulls toward, picked where the stroke started. */
  target?: number;
};

/** Metres per second a full-strength raise or lower moves the brush's centre. */
export const RAISE_SPEED = 4;
/** Fraction per second a full-strength smooth or flatten closes the gap. */
export const BLEND_SPEED = 6;

/** Smooth 1 → 0 across the radius, so a stroke has no visible rim. */
function falloff(distance: number, radius: number): number {
  if (distance >= radius) return 0;
  const t = 1 - distance / radius;
  return t * t * (3 - 2 * t);
}

/**
 * Apply one brush step at a scene position. `dt` is seconds since the last step, so the
 * stroke's effect follows time, not the pointer's event rate. Returns the parcels whose
 * vertices changed, for re-meshing.
 */
export function applyBrush(
  field: TerrainField,
  brush: Brush,
  center: { x: number; z: number },
  dt: number,
): Coords[] {
  const { columns, rows, heights, edgeWeights, maxHeight } = field;
  const colMin = Math.max(0, Math.floor((center.x - brush.radius - field.xOf(0)) / CELL_SIZE));
  const colMax = Math.min(
    columns - 1,
    Math.ceil((center.x + brush.radius - field.xOf(0)) / CELL_SIZE),
  );
  const rowMin = Math.max(0, Math.floor((center.z - brush.radius - field.zOf(0)) / CELL_SIZE));
  const rowMax = Math.min(
    rows - 1,
    Math.ceil((center.z + brush.radius - field.zOf(0)) / CELL_SIZE),
  );
  if (colMin > colMax || rowMin > rowMax) return [];

  // Smoothing reads the heights before this step, so the result doesn't depend on loop order.
  const before = brush.kind === 'smooth' ? heights.slice() : heights;
  let changedColMin = Infinity;
  let changedColMax = -Infinity;
  let changedRowMin = Infinity;
  let changedRowMax = -Infinity;

  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const i = field.index(col, row);
      const lock = edgeWeights[i];
      if (lock === 0) continue;
      const w = falloff(
        Math.hypot(field.xOf(col) - center.x, field.zOf(row) - center.z),
        brush.radius,
      );
      if (w === 0) continue;
      const amount = brush.strength * w * lock;
      const h = heights[i];
      let next = h;
      switch (brush.kind) {
        case 'raise':
          next = h + RAISE_SPEED * amount * dt;
          break;
        case 'lower':
          next = h - RAISE_SPEED * amount * dt;
          break;
        case 'smooth': {
          const average = neighbourAverage(field, before, col, row);
          next = h + (average - h) * Math.min(1, BLEND_SPEED * amount * dt);
          break;
        }
        case 'flatten': {
          const target = brush.target ?? h;
          next = h + (target - h) * Math.min(1, BLEND_SPEED * amount * dt);
          break;
        }
        case 'paint':
          break;
      }
      next = Math.min(maxHeight, Math.max(0, next));
      if (next === h) continue;
      heights[i] = next;
      changedColMin = Math.min(changedColMin, col);
      changedColMax = Math.max(changedColMax, col);
      changedRowMin = Math.min(changedRowMin, row);
      changedRowMax = Math.max(changedRowMax, row);
    }
  }
  if (changedColMin > changedColMax) return [];
  return field.parcelsAffectedBy(changedColMin, changedColMax, changedRowMin, changedRowMax);
}

function neighbourAverage(field: TerrainField, heights: Float32Array, col: number, row: number) {
  let sum = 0;
  let count = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const c = col + dc;
      const r = row + dr;
      if (c < 0 || r < 0 || c >= field.columns || r >= field.rows) continue;
      sum += heights[field.index(c, r)];
      count++;
    }
  }
  return sum / count;
}

/**
 * Set every vertex to `height`, eased to 0 at locked edges. The panel's "Reset to height";
 * a raised base is how a creator digs: the ground line can't be walked below.
 */
export function fillHeight(field: TerrainField, height: number): Coords[] {
  const clamped = Math.min(field.maxHeight, Math.max(0, height));
  for (let i = 0; i < field.heights.length; i++) {
    field.heights[i] = clamped * field.edgeWeights[i];
  }
  return field.layout.parcels;
}

/**
 * Paint every cell of the scene whose centre lies within the brush with `layer`. Painting
 * moves no vertex, so only the parcels holding a changed cell need a new model.
 */
export function applyPaint(
  field: TerrainField,
  center: { x: number; z: number },
  radius: number,
  layer: number,
): Coords[] {
  const changed = new Map<string, Coords>();
  const reach = (value: number, origin: number, limit: number, round: (n: number) => number) =>
    Math.min(limit - 1, Math.max(0, round((value - origin) / CELL_SIZE - 0.5)));
  const colMin = reach(center.x - radius, field.xOf(0), field.cellColumns, Math.floor);
  const colMax = reach(center.x + radius, field.xOf(0), field.cellColumns, Math.ceil);
  const rowMin = reach(center.z - radius, field.zOf(0), field.cellRows, Math.floor);
  const rowMax = reach(center.z + radius, field.zOf(0), field.cellRows, Math.ceil);
  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const x = field.xOf(col) + CELL_SIZE / 2;
      const z = field.zOf(row) + CELL_SIZE / 2;
      if (Math.hypot(x - center.x, z - center.z) > radius) continue;
      const parcel = field.parcelOfCell(col, row);
      if (!field.isOwned(parcel)) continue;
      const i = field.cellIndex(col, row);
      if (field.paint[i] === layer) continue;
      field.paint[i] = layer;
      changed.set(parcelKey(parcel), parcel);
    }
  }
  return [...changed.values()];
}

import type { Coords, TerrainField } from './field';
import { CELL_HAND, CELL_HOLE, CELL_OPEN, NO_TINT, parcelKey } from './field';

export type BrushKind = 'raise' | 'lower' | 'smooth' | 'flatten' | 'paint';

/** How a brush's effect fades from its centre to its rim. */
export type FalloffKind = 'smooth' | 'linear' | 'sharp' | 'flat';
export const FALLOFF_KINDS: FalloffKind[] = ['smooth', 'linear', 'sharp', 'flat'];

export type Brush = {
  kind: BrushKind;
  /** Metres. */
  radius: number;
  /** 0..1. */
  strength: number;
  /** The height `flatten` pulls toward, picked where the stroke started. */
  target?: number;
  falloff?: FalloffKind;
};

/** Metres per second a full-strength raise or lower moves the brush's centre. */
export const RAISE_SPEED = 4;
/** Fraction per second a full-strength smooth or flatten closes the gap. */
export const BLEND_SPEED = 6;

/** Share of the radius over which a flat brush still fades, so its rim isn't a cliff. */
const FLAT_RIM = 0.1;

/**
 * The brush's weight at `distance` from its centre, 1 → 0 across the radius: smooth (an
 * S-curve with no visible rim), linear (a cone), sharp (a point) or flat (a plateau).
 */
export function falloffWeight(kind: FalloffKind, distance: number, radius: number): number {
  if (distance >= radius) return 0;
  const t = 1 - distance / radius;
  switch (kind) {
    case 'smooth':
      return t * t * (3 - 2 * t);
    case 'linear':
      return t;
    case 'sharp':
      return t * t * t;
    case 'flat':
      return Math.min(1, t / FLAT_RIM);
  }
}

/** Distance from the centre where the brush's weight is one half, for the cursor's inner ring. */
export function halfWeightRadius(kind: FalloffKind, radius: number): number {
  switch (kind) {
    case 'smooth':
    case 'linear':
      return radius / 2;
    case 'sharp':
      return radius * (1 - Math.cbrt(0.5));
    case 'flat':
      return radius * (1 - FLAT_RIM / 2);
  }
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
  /** How much each vertex may move, 0..1 (masks); all of them fully without it. */
  mask?: (vertex: number) => number,
): Coords[] {
  const { columns, rows, heights, edgeWeights, maxHeight } = field;
  const { cellSize } = field;
  const colMin = Math.max(0, Math.floor((center.x - brush.radius - field.xOf(0)) / cellSize));
  const colMax = Math.min(
    columns - 1,
    Math.ceil((center.x + brush.radius - field.xOf(0)) / cellSize),
  );
  const rowMin = Math.max(0, Math.floor((center.z - brush.radius - field.zOf(0)) / cellSize));
  const rowMax = Math.min(rows - 1, Math.ceil((center.z + brush.radius - field.zOf(0)) / cellSize));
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
      const lock = edgeWeights[i] * (mask ? mask(i) : 1);
      if (lock === 0) continue;
      const w = falloffWeight(
        brush.falloff ?? 'smooth',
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

/** Track the vertex range a change touched, and turn it into the parcels to re-mesh. */
class ChangedRange {
  colMin = Infinity;
  colMax = -Infinity;
  rowMin = Infinity;
  rowMax = -Infinity;
  add(col: number, row: number) {
    this.colMin = Math.min(this.colMin, col);
    this.colMax = Math.max(this.colMax, col);
    this.rowMin = Math.min(this.rowMin, row);
    this.rowMax = Math.max(this.rowMax, row);
  }
  parcels(field: TerrainField): Coords[] {
    if (this.colMin > this.colMax) return [];
    return field.parcelsAffectedBy(this.colMin, this.colMax, this.rowMin, this.rowMax);
  }
}

export type RampEnd = { x: number; y: number; z: number };

/**
 * A straight slope from `start` to `end`, `width` metres wide, with a shoulder as wide
 * again on each side that blends into the ground around it. Ends beyond the segment are
 * rounded, so a ramp meets the ground it starts and ends on.
 */
export function applyRamp(
  field: TerrainField,
  start: RampEnd,
  end: RampEnd,
  width: number,
): Coords[] {
  const half = width / 2;
  const reach = half * 2;
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const lengthSq = dx * dx + dz * dz;
  const { cellSize } = field;
  const colMin = Math.max(
    0,
    Math.floor((Math.min(start.x, end.x) - reach - field.xOf(0)) / cellSize),
  );
  const colMax = Math.min(
    field.columns - 1,
    Math.ceil((Math.max(start.x, end.x) + reach - field.xOf(0)) / cellSize),
  );
  const rowMin = Math.max(
    0,
    Math.floor((Math.min(start.z, end.z) - reach - field.zOf(0)) / cellSize),
  );
  const rowMax = Math.min(
    field.rows - 1,
    Math.ceil((Math.max(start.z, end.z) + reach - field.zOf(0)) / cellSize),
  );
  const changed = new ChangedRange();
  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const i = field.index(col, row);
      const lock = field.edgeWeights[i];
      if (lock === 0) continue;
      const px = field.xOf(col) - start.x;
      const pz = field.zOf(row) - start.z;
      const t = lengthSq > 0 ? Math.min(1, Math.max(0, (px * dx + pz * dz) / lengthSq)) : 0;
      const distance = Math.hypot(px - t * dx, pz - t * dz);
      if (distance >= reach) continue;
      const blend = distance <= half ? 1 : 1 - smoothstep((distance - half) / (reach - half));
      const target = start.y + (end.y - start.y) * t;
      const h = field.heights[i];
      const next = Math.min(field.maxHeight, Math.max(0, h + (target - h) * blend * lock));
      if (next === h) continue;
      field.heights[i] = next;
      changed.add(col, row);
    }
  }
  return changed.parcels(field);
}

const smoothstep = (t: number) => {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
};

/**
 * Lift all the ground by `amount` metres (eased to nothing at locked edges), so there is
 * room to dig: the walkable floor of every client is at 0.
 */
export function raiseAll(field: TerrainField, amount: number): Coords[] {
  for (let i = 0; i < field.heights.length; i++) {
    const lifted = field.heights[i] + amount * field.edgeWeights[i];
    field.heights[i] = Math.min(field.maxHeight, Math.max(0, lifted));
  }
  return field.layout.parcels;
}

/** Replace every height with the given ones (same grid), eased to 0 at locked edges. */
export function setHeights(field: TerrainField, heights: Float32Array): Coords[] {
  for (let i = 0; i < field.heights.length; i++) {
    const target = Math.min(field.maxHeight, Math.max(0, heights[i]));
    field.heights[i] = target * field.edgeWeights[i];
  }
  return field.layout.parcels;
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

/** The cells of the scene whose centre lies within a circle, with the parcel of each. */
function cellsWithin(
  field: TerrainField,
  center: { x: number; z: number },
  radius: number,
  visit: (cell: number, parcel: Coords, col: number, row: number) => void,
) {
  const { cellSize } = field;
  const reach = (value: number, origin: number, limit: number, round: (n: number) => number) =>
    Math.min(limit - 1, Math.max(0, round((value - origin) / cellSize - 0.5)));
  const colMin = reach(center.x - radius, field.xOf(0), field.cellColumns, Math.floor);
  const colMax = reach(center.x + radius, field.xOf(0), field.cellColumns, Math.ceil);
  const rowMin = reach(center.z - radius, field.zOf(0), field.cellRows, Math.floor);
  const rowMax = reach(center.z + radius, field.zOf(0), field.cellRows, Math.ceil);
  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const x = field.xOf(col) + cellSize / 2;
      const z = field.zOf(row) + cellSize / 2;
      if (Math.hypot(x - center.x, z - center.z) > radius) continue;
      const parcel = field.parcelOfCell(col, row);
      if (!field.isOwned(parcel)) continue;
      visit(field.cellIndex(col, row), parcel, col, row);
    }
  }
}

/**
 * Paint every cell of the scene whose centre lies within the brush with `layer`, marking it
 * painted by hand so slope rules leave it alone; `layer` null hands the cells back to the
 * rules (showing the first layer where none matches). Painting moves no vertex, so only the
 * parcels holding a changed cell need a new model.
 */
export function applyPaint(
  field: TerrainField,
  center: { x: number; z: number },
  radius: number,
  layer: number | null,
  allowed: (cell: number) => boolean = () => true,
): Coords[] {
  const changed = new Map<string, Coords>();
  cellsWithin(field, center, radius, (i, parcel) => {
    if (!allowed(i)) return;
    const paint = layer ?? 0;
    const flags = layer === null ? field.flags[i] & ~CELL_HAND : field.flags[i] | CELL_HAND;
    if (field.paint[i] === paint && field.flags[i] === flags) return;
    field.paint[i] = paint;
    field.flags[i] = flags;
    changed.set(parcelKey(parcel), parcel);
  });
  return [...changed.values()];
}

/**
 * Set or clear a `CELL_*` flag on the cells within the brush. Returns the parcels whose
 * models it changes: a hole also reshapes the ground of the cells around it.
 */
export function applyCellFlag(
  field: TerrainField,
  center: { x: number; z: number },
  radius: number,
  flag: number,
  on: boolean,
  allowed: (cell: number) => boolean = () => true,
): Coords[] {
  const range = new ChangedRange();
  cellsWithin(field, center, radius, (i, _parcel, col, row) => {
    if (!allowed(i)) return;
    const next = on ? field.flags[i] | flag : field.flags[i] & ~flag;
    if (next === field.flags[i]) return;
    field.flags[i] = next;
    range.add(col, row);
    range.add(col + 1, row + 1);
  });
  return range.parcels(field);
}

/**
 * Cut holes within the brush, each with or without a dark floor, or fill them (`cut` false).
 * Re-cutting a hole changes its floor. Returns the parcels to re-mesh.
 */
export function applyHoles(
  field: TerrainField,
  center: { x: number; z: number },
  radius: number,
  cut: boolean,
  floor: boolean,
  allowed: (cell: number) => boolean = () => true,
): Coords[] {
  const range = new ChangedRange();
  cellsWithin(field, center, radius, (i, _parcel, col, row) => {
    if (!allowed(i)) return;
    const cleared = field.flags[i] & ~(CELL_HOLE | CELL_OPEN);
    const next = !cut ? cleared : cleared | CELL_HOLE | (floor ? 0 : CELL_OPEN);
    if (next === field.flags[i]) return;
    field.flags[i] = next;
    range.add(col, row);
    range.add(col + 1, row + 1);
  });
  return range.parcels(field);
}

/**
 * Blend the tint of the vertices within the brush toward `color` (sRGB bytes), or back to
 * none, at a rate set by strength and falloff. Returns the parcels to re-mesh.
 */
export function applyTint(
  field: TerrainField,
  center: { x: number; z: number },
  brush: { radius: number; strength: number; falloff: FalloffKind },
  color: [number, number, number] | null,
  dt: number,
  mask?: (vertex: number) => number,
): Coords[] {
  const { cellSize } = field;
  const colMin = Math.max(0, Math.floor((center.x - brush.radius - field.xOf(0)) / cellSize));
  const colMax = Math.min(
    field.columns - 1,
    Math.ceil((center.x + brush.radius - field.xOf(0)) / cellSize),
  );
  const rowMin = Math.max(0, Math.floor((center.z - brush.radius - field.zOf(0)) / cellSize));
  const rowMax = Math.min(
    field.rows - 1,
    Math.ceil((center.z + brush.radius - field.zOf(0)) / cellSize),
  );
  const target = color ?? [NO_TINT, NO_TINT, NO_TINT];
  const range = new ChangedRange();
  for (let row = rowMin; row <= rowMax; row++) {
    for (let col = colMin; col <= colMax; col++) {
      const i = field.index(col, row);
      if (!field.parcelsOfVertex(col, row).some(p => field.isOwned(p))) continue;
      const w =
        falloffWeight(
          brush.falloff,
          Math.hypot(field.xOf(col) - center.x, field.zOf(row) - center.z),
          brush.radius,
        ) * (mask ? mask(i) : 1);
      if (w === 0) continue;
      const blend = Math.min(1, BLEND_SPEED * brush.strength * w * dt);
      let moved = false;
      for (let k = 0; k < 3; k++) {
        const now = field.tint[i * 3 + k];
        let next = Math.round(now + (target[k] - now) * blend);
        // Always step at least one unit, so a slow brush still arrives.
        if (next === now && now !== target[k]) next = now + Math.sign(target[k] - now);
        if (next !== now) {
          field.tint[i * 3 + k] = next;
          moved = true;
        }
      }
      if (moved) range.add(col, row);
    }
  }
  return range.parcels(field);
}

/** Grow or thin grass on the cells within the brush, at a rate set by strength. */
export function applyGrass(
  field: TerrainField,
  center: { x: number; z: number },
  brush: { radius: number; strength: number; falloff: FalloffKind },
  grow: boolean,
  dt: number,
  allowed: (cell: number) => boolean = () => true,
): Coords[] {
  const changed = new Map<string, Coords>();
  cellsWithin(field, center, brush.radius, (i, parcel, col, row) => {
    if (!allowed(i)) return;
    const distance = Math.hypot(
      field.xOf(col) + field.cellSize / 2 - center.x,
      field.zOf(row) + field.cellSize / 2 - center.z,
    );
    const w = falloffWeight(brush.falloff, distance, brush.radius);
    const step = Math.max(1, Math.round(255 * BLEND_SPEED * 0.25 * brush.strength * w * dt));
    const now = field.grass[i];
    const next = grow ? Math.min(255, now + step) : Math.max(0, now - step);
    if (w === 0 || next === now) return;
    field.grass[i] = next;
    changed.set(parcelKey(parcel), parcel);
  });
  return [...changed.values()];
}

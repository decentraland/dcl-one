import type { TerrainField } from './field';
import { CELL_HOLE, CELL_LOCK } from './field';
import { cellSlopes } from './effective';

/** What a brush may touch, as the panel's Masks section sets it for one tab. */
export type BrushMask = {
  /** Degrees; the brush acts only where the slope lies between them. */
  slopeMin: number;
  slopeMax: number;
  /** Scatter only: layer numbers copies may stand on; null for every layer. */
  layers: number[] | null;
};

export const NO_MASK: BrushMask = { slopeMin: 0, slopeMax: 90, layers: null };

/** Degrees over which the slope filter fades, so a sculpted edge along it isn't a step. */
const SLOPE_FADE = 2;

/** The masks of one stroke, worked out when it starts so a stroke can't fight itself. */
export type StrokeMask = {
  /** How much a vertex may move or change colour, 0..1. */
  vertex: (index: number) => number;
  /** Whether a cell may change. */
  cell: (index: number) => boolean;
  /** Whether a scene position may take a copy or lose one. */
  point: (x: number, z: number) => boolean;
};

const isFull = (mask: BrushMask) => mask.slopeMin <= 0 && mask.slopeMax >= 90 && !mask.layers;

/**
 * The masks a stroke follows: locked cells (and for vertices, the corners of locked cells)
 * are left alone, so are slopes outside the range and, for copies, cells of other layers
 * (`layers` reads the cells' layers as baked: `paint` of the bake's field) and holes.
 */
export function strokeMask(
  field: TerrainField,
  mask: BrushMask,
  paint: Uint8Array = field.paint,
): StrokeMask {
  const { flags } = field;
  const anyLock = flags.some(f => (f & CELL_LOCK) !== 0);
  const full = isFull(mask);
  const slopes = full ? null : cellSlopes(field);
  const layers = mask.layers ? new Set(mask.layers) : null;

  const slopeWeight = (slope: number) => {
    if (slope < mask.slopeMin) return Math.max(0, 1 - (mask.slopeMin - slope) / SLOPE_FADE);
    if (slope > mask.slopeMax) return Math.max(0, 1 - (slope - mask.slopeMax) / SLOPE_FADE);
    return 1;
  };

  let vertexWeights: Float32Array | null = null;
  if (anyLock || slopes) {
    vertexWeights = new Float32Array(field.columns * field.rows);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        let locked = false;
        let slope = 0;
        let count = 0;
        for (let dr = -1; dr <= 0; dr++) {
          for (let dc = -1; dc <= 0; dc++) {
            const c = col + dc;
            const r = row + dr;
            if (c < 0 || r < 0 || c >= field.cellColumns || r >= field.cellRows) continue;
            const cell = field.cellIndex(c, r);
            if (flags[cell] & CELL_LOCK) locked = true;
            if (slopes) slope += slopes[cell];
            count++;
          }
        }
        vertexWeights[field.index(col, row)] = locked
          ? 0
          : slopes && count
            ? slopeWeight(slope / count)
            : 1;
      }
    }
  }

  const cell = (index: number) => {
    if (flags[index] & CELL_LOCK) return false;
    if (slopes && slopeWeight(slopes[index]) < 0.5) return false;
    if (layers && !layers.has(paint[index])) return false;
    return true;
  };

  return {
    vertex: vertexWeights ? (index: number) => vertexWeights![index] : () => 1,
    cell,
    point(x, z) {
      const index = field.cellAt(x, z);
      if (index < 0) return false;
      if (flags[index] & CELL_HOLE) return false;
      return cell(index);
    },
  };
}

/** Most points the locked-area outline draws, so the Bevy viewport's line boxes stay few. */
const MAX_LOCK_POINTS = 1500;

/**
 * The borders of the locked cells as straight runs along the grid, at the ground's height,
 * for the viewport to outline. Stops adding runs at `MAX_LOCK_POINTS` points.
 */
export function lockOutline(
  field: TerrainField,
): Array<Array<{ x: number; y: number; z: number }>> {
  const { flags, cellColumns, cellRows } = field;
  const locked = (c: number, r: number) =>
    c >= 0 &&
    r >= 0 &&
    c < cellColumns &&
    r < cellRows &&
    (flags[field.cellIndex(c, r)] & CELL_LOCK) !== 0;
  const lines: Array<Array<{ x: number; y: number; z: number }>> = [];
  let points = 0;
  const at = (col: number, row: number) => ({
    x: field.xOf(col),
    y: field.heightAt(col, row) + 0.08,
    z: field.zOf(row),
  });
  const run = (from: [number, number], to: [number, number], horizontal: boolean) => {
    if (points >= MAX_LOCK_POINTS) return;
    // Follow the ground along the run, a point per few cells.
    const length = horizontal ? to[0] - from[0] : to[1] - from[1];
    const every = Math.max(1, Math.round(length / 8));
    const line = [];
    for (let k = 0; k <= length; k += every) {
      line.push(horizontal ? at(from[0] + k, from[1]) : at(from[0], from[1] + k));
    }
    if (length % every !== 0) line.push(at(to[0], to[1]));
    points += line.length;
    lines.push(line);
  };
  // Horizontal borders: between row r-1 and r.
  for (let r = 0; r <= cellRows; r++) {
    let start = -1;
    for (let c = 0; c <= cellColumns; c++) {
      const edge = c < cellColumns && locked(c, r) !== locked(c, r - 1);
      if (edge && start < 0) start = c;
      if (!edge && start >= 0) {
        run([start, r], [c, r], true);
        start = -1;
      }
    }
  }
  for (let c = 0; c <= cellColumns; c++) {
    let start = -1;
    for (let r = 0; r <= cellRows; r++) {
      const edge = r < cellRows && locked(c, r) !== locked(c - 1, r);
      if (edge && start < 0) start = r;
      if (!edge && start >= 0) {
        run([c, start], [c, r], false);
        start = -1;
      }
    }
  }
  return lines;
}

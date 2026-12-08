import type { PaintLayer } from './codec';
import type { TerrainField } from './field';
import { CELL_HAND } from './field';

const DEGREES = 180 / Math.PI;

/** A cell's slope in degrees, from its four corners. */
export function cellSlope(field: TerrainField, col: number, row: number): number {
  const h00 = field.heightAt(col, row);
  const h10 = field.heightAt(col + 1, row);
  const h01 = field.heightAt(col, row + 1);
  const h11 = field.heightAt(col + 1, row + 1);
  const gx = (h10 - h00 + (h11 - h01)) / (2 * field.cellSize);
  const gz = (h01 - h00 + (h11 - h10)) / (2 * field.cellSize);
  return Math.atan(Math.hypot(gx, gz)) * DEGREES;
}

/** Every cell's slope in degrees. */
export function cellSlopes(field: TerrainField): Float32Array {
  const slopes = new Float32Array(field.cellColumns * field.cellRows);
  for (let row = 0; row < field.cellRows; row++) {
    for (let col = 0; col < field.cellColumns; col++) {
      slopes[field.cellIndex(col, row)] = cellSlope(field, col, row);
    }
  }
  return slopes;
}

/** The slope in degrees at a scene position (that of the cell under it), or 0 outside. */
export function slopeAt(field: TerrainField, x: number, z: number): number {
  const col = Math.floor((x - field.xOf(0)) / field.cellSize);
  const row = Math.floor((z - field.zOf(0)) / field.cellSize);
  if (col < 0 || row < 0 || col >= field.cellColumns || row >= field.cellRows) return 0;
  return cellSlope(field, col, row);
}

const cellHeight = (field: TerrainField, col: number, row: number) =>
  (field.heightAt(col, row) +
    field.heightAt(col + 1, row) +
    field.heightAt(col, row + 1) +
    field.heightAt(col + 1, row + 1)) /
  4;

/** The layer whose rule a cell matches, the last in the list winning; -1 for none. */
function ruleLayer(layers: PaintLayer[], slope: number, height: number): number {
  for (let l = layers.length - 1; l >= 0; l--) {
    const rule = layers[l].rule;
    if (!rule) continue;
    if (slope < rule.slopeMin || slope > rule.slopeMax) continue;
    if (height < rule.heightMin || height > rule.heightMax) continue;
    return l;
  }
  return -1;
}

/** The layer a cell is drawn with: its own when painted by hand, else its rule's, else its own. */
export function effectiveLayerAt(
  field: TerrainField,
  layers: PaintLayer[],
  col: number,
  row: number,
): number {
  const cell = field.cellIndex(col, row);
  if (field.flags[cell] & CELL_HAND) return field.paint[cell];
  const layer = ruleLayer(layers, cellSlope(field, col, row), cellHeight(field, col, row));
  return layer >= 0 ? layer : field.paint[cell];
}

/** Degrees over which a cover thins from full depth to none, below its `maxSlope`. */
const COVER_FADE = 10;

/**
 * The terrain as its bake draws it: each cell nobody painted by hand takes the layer whose
 * slope rule it matches (or keeps its own with none), and the ground rises under layers
 * that cover it, thinning on slopes and easing in over the layer's soft edge. Returns the
 * field itself when no layer has a rule or a cover.
 */
export function effectiveField(field: TerrainField, layers: PaintLayer[]): TerrainField {
  const rules = layers.some(l => l.rule);
  const covers = layers.some(l => l.cover);
  if (!rules && !covers) return field;
  const out = field.clone();
  const { cellColumns, cellRows } = field;
  const slopes = cellSlopes(field);

  if (rules) {
    for (let row = 0; row < cellRows; row++) {
      for (let col = 0; col < cellColumns; col++) {
        const cell = field.cellIndex(col, row);
        if (field.flags[cell] & CELL_HAND) continue;
        const layer = ruleLayer(layers, slopes[cell], cellHeight(field, col, row));
        if (layer >= 0) out.paint[cell] = layer;
      }
    }
  }

  if (covers) {
    // Each cell's blanket, then each vertex the mean of its cells', then blurred over the
    // widest covering layer's soft edge.
    const depth = new Float32Array(cellColumns * cellRows);
    let widest = 0;
    for (let cell = 0; cell < depth.length; cell++) {
      const layer = layers[out.paint[cell]];
      const cover = layer?.cover;
      if (!cover) continue;
      widest = Math.max(widest, layer.edge);
      const fade = Math.min(1, Math.max(0, (cover.maxSlope - slopes[cell]) / COVER_FADE));
      depth[cell] = cover.depth * fade;
    }
    let lift = new Float32Array(field.columns * field.rows);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        let sum = 0;
        let count = 0;
        for (let dr = -1; dr <= 0; dr++) {
          for (let dc = -1; dc <= 0; dc++) {
            const c = col + dc;
            const r = row + dr;
            if (c < 0 || r < 0 || c >= cellColumns || r >= cellRows) continue;
            sum += depth[field.cellIndex(c, r)];
            count++;
          }
        }
        lift[field.index(col, row)] = count ? sum / count : 0;
      }
    }
    const radius = Math.round(widest / field.cellSize / 2);
    if (radius > 0) lift = boxBlur(lift, field.columns, field.rows, radius);
    for (let i = 0; i < lift.length; i++) {
      if (lift[i] > 0 && field.edgeWeights[i] > 0) {
        out.heights[i] = Math.min(
          field.maxHeight,
          field.heights[i] + lift[i] * field.edgeWeights[i],
        );
      }
    }
  }
  return out;
}

/** A separable box blur of `radius` vertices, clamped at the grid's sides. */
function boxBlur(values: Float32Array, columns: number, rows: number, radius: number) {
  const pass = (from: Float32Array, along: 'row' | 'col') => {
    const to = new Float32Array(from.length);
    const length = along === 'row' ? columns : rows;
    const lines = along === 'row' ? rows : columns;
    const at = (line: number, k: number) =>
      along === 'row' ? line * columns + k : k * columns + line;
    for (let line = 0; line < lines; line++) {
      for (let k = 0; k < length; k++) {
        let sum = 0;
        let count = 0;
        for (let d = -radius; d <= radius; d++) {
          const kk = k + d;
          if (kk < 0 || kk >= length) continue;
          sum += from[at(line, kk)];
          count++;
        }
        to[at(line, k)] = sum / count;
      }
    }
    return to;
  };
  return pass(pass(values, 'row'), 'col');
}

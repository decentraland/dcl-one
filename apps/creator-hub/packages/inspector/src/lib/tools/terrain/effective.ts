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

/**
 * `effectiveField` kept up to date as the source changes, recomputing only around the change:
 * a brush stroke touches a few metres, and the whole scene's slopes, rules and cover blur
 * cost far more than one frame. `field` always equals `effectiveField(source, layers)`.
 */
export class EffectiveField {
  field: TerrainField;
  private readonly rules: boolean;
  private readonly covers: boolean;
  /** Per layer with a cover, the cells drawn with it, which decide the blur's reach. */
  private coverCells: number[] = [];
  private widest = 0;

  constructor(
    readonly source: TerrainField,
    readonly layers: PaintLayer[],
  ) {
    this.rules = layers.some(l => l.rule);
    this.covers = layers.some(l => l.cover);
    this.field = source;
    this.rebuild();
  }

  /** Compute everything again, as `effectiveField` does. */
  rebuild(): void {
    this.field = effectiveField(this.source, this.layers);
    if (!this.covers) return;
    this.coverCells = this.layers.map(() => 0);
    for (const layer of this.field.paint) if (this.layers[layer]?.cover) this.coverCells[layer]++;
    this.widest = this.coverWidth();
  }

  /**
   * The source changed at the vertices `col0..col1` × `row0..row1` (inclusive) and at the
   * cells those vertices bound; bring `field` up to date.
   */
  update(col0: number, row0: number, col1: number, row1: number): void {
    if (this.field === this.source) return;
    const src = this.source;
    const out = this.field;
    const { columns, rows, cellColumns, cellRows } = src;
    const v0c = Math.max(0, col0);
    const v0r = Math.max(0, row0);
    const v1c = Math.min(columns - 1, col1);
    const v1r = Math.min(rows - 1, row1);
    if (v0c > v1c || v0r > v1r) return;
    for (let row = v0r; row <= v1r; row++) {
      for (let col = v0c; col <= v1c; col++) {
        const i = src.index(col, row);
        out.tint[i * 3] = src.tint[i * 3];
        out.tint[i * 3 + 1] = src.tint[i * 3 + 1];
        out.tint[i * 3 + 2] = src.tint[i * 3 + 2];
      }
    }
    // Every cell with a corner in the range.
    const c0 = Math.max(0, v0c - 1);
    const r0 = Math.max(0, v0r - 1);
    const c1 = Math.min(cellColumns - 1, v1c);
    const r1 = Math.min(cellRows - 1, v1r);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const cell = src.cellIndex(col, row);
        out.flags[cell] = src.flags[cell];
        out.grass[cell] = src.grass[cell];
        let layer = src.paint[cell];
        if (this.rules && !(src.flags[cell] & CELL_HAND)) {
          const slope = Math.fround(cellSlope(src, col, row));
          const ruled = ruleLayer(this.layers, slope, cellHeight(src, col, row));
          if (ruled >= 0) layer = ruled;
        }
        const was = out.paint[cell];
        if (this.covers && was !== layer) {
          if (this.layers[was]?.cover) this.coverCells[was]--;
          if (this.layers[layer]?.cover) this.coverCells[layer]++;
        }
        out.paint[cell] = layer;
      }
    }
    if (!this.covers) {
      for (let row = v0r; row <= v1r; row++) {
        for (let col = v0c; col <= v1c; col++) {
          out.heights[src.index(col, row)] = src.heights[src.index(col, row)];
        }
      }
      return;
    }
    if (this.coverWidth() !== this.widest) {
      this.rebuild();
      return;
    }
    const radius = Math.round(this.widest / src.cellSize / 2);
    // The vertices whose cover can change: the cells' corners, spread by the blur.
    const w0c = Math.max(0, v0c - 1 - radius);
    const w0r = Math.max(0, v0r - 1 - radius);
    const w1c = Math.min(columns - 1, v1c + 1 + radius);
    const w1r = Math.min(rows - 1, v1r + 1 + radius);
    // The unblurred lift the blur reads for them.
    const l0c = Math.max(0, w0c - radius);
    const l0r = Math.max(0, w0r - radius);
    const l1c = Math.min(columns - 1, w1c + radius);
    const l1r = Math.min(rows - 1, w1r + radius);
    const lw = l1c - l0c + 1;
    const lh = l1r - l0r + 1;
    const depthOf = (col: number, row: number) => {
      const cell = src.cellIndex(col, row);
      const cover = this.layers[out.paint[cell]]?.cover;
      if (!cover) return 0;
      const slope = Math.fround(cellSlope(src, col, row));
      const fade = Math.min(1, Math.max(0, (cover.maxSlope - slope) / COVER_FADE));
      return Math.fround(cover.depth * fade);
    };
    const lift = new Float32Array(lw * lh);
    for (let row = l0r; row <= l1r; row++) {
      for (let col = l0c; col <= l1c; col++) {
        let sum = 0;
        let count = 0;
        for (let dr = -1; dr <= 0; dr++) {
          for (let dc = -1; dc <= 0; dc++) {
            const c = col + dc;
            const r = row + dr;
            if (c < 0 || r < 0 || c >= cellColumns || r >= cellRows) continue;
            sum += depthOf(c, r);
            count++;
          }
        }
        lift[(row - l0r) * lw + (col - l0c)] = count ? sum / count : 0;
      }
    }
    let blurred = lift;
    let b0c = l0c;
    let b0r = l0r;
    let bw = lw;
    if (radius > 0) {
      // Along rows for the output's columns, over every row the second pass reads.
      const ww = w1c - w0c + 1;
      const across = new Float32Array(ww * lh);
      for (let y = 0; y < lh; y++) {
        for (let col = w0c; col <= w1c; col++) {
          let sum = 0;
          let count = 0;
          for (let d = -radius; d <= radius; d++) {
            const cc = col + d;
            if (cc < 0 || cc >= columns) continue;
            sum += lift[y * lw + (cc - l0c)];
            count++;
          }
          across[y * ww + (col - w0c)] = sum / count;
        }
      }
      const wh = w1r - w0r + 1;
      blurred = new Float32Array(ww * wh);
      for (let row = w0r; row <= w1r; row++) {
        for (let x = 0; x < ww; x++) {
          let sum = 0;
          let count = 0;
          for (let d = -radius; d <= radius; d++) {
            const rr = row + d;
            if (rr < 0 || rr >= rows) continue;
            sum += across[(rr - l0r) * ww + x];
            count++;
          }
          blurred[(row - w0r) * ww + x] = sum / count;
        }
      }
      b0c = w0c;
      b0r = w0r;
      bw = ww;
    }
    for (let row = w0r; row <= w1r; row++) {
      for (let col = w0c; col <= w1c; col++) {
        const i = src.index(col, row);
        const l = blurred[(row - b0r) * bw + (col - b0c)];
        out.heights[i] =
          l > 0 && src.edgeWeights[i] > 0
            ? Math.min(src.maxHeight, src.heights[i] + l * src.edgeWeights[i])
            : src.heights[i];
      }
    }
  }

  private coverWidth(): number {
    let widest = 0;
    this.layers.forEach((layer, i) => {
      if (layer.cover && this.coverCells[i] > 0) widest = Math.max(widest, layer.edge);
    });
    return widest;
  }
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

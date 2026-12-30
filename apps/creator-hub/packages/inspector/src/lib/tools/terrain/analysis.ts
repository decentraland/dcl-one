import type { Coords, TerrainField } from './field';
import { CELL_HOLE, PARCEL_SIZE } from './field';
import type { ChunkMesh } from './mesh';
import { DETAIL_TOLERANCE, VISIBLE_LIFT, chunkOrigin } from './mesh';
import { msg } from '../../i18n/msg';

/**
 * Editor-only views of the ground's shape: each vertex coloured by its slope, and contour
 * lines every few metres of height, as one mesh per parcel just above the ground. Never
 * part of the scene: Babylon draws it as a preview mesh, Bevy in a preview model.
 */

export type AnalysisView = {
  /** Colour the ground by slope: green under 20°, yellow up to 35°, red above. */
  slope: boolean;
  /** Metres between contour lines, or null for none. */
  contours: number | null;
};

export const NO_ANALYSIS: AnalysisView = { slope: false, contours: null };
export const CONTOUR_STEPS = [0.5, 1, 2, 5];
export const SLOPE_BANDS = [
  { below: 20, name: msg('Walkable'), color: [0.18, 0.55, 0.16] as const },
  { below: 35, name: msg('Steep'), color: [0.85, 0.7, 0.08] as const },
  { below: 90, name: msg('Cliff'), color: [0.78, 0.12, 0.08] as const },
];

export const isAnalysisOn = (view: AnalysisView) => view.slope || view.contours !== null;

/** Above the ground's own lift and its simplification, so the view never flickers through it. */
const ANALYSIS_LIFT = VISIBLE_LIFT + Math.max(...Object.values(DETAIL_TOLERANCE)) + 0.02;
/** Metres across a contour line; every fifth is twice as wide. */
const CONTOUR_WIDTH = 0.07;
/** Most contour segments one parcel draws, so a jagged parcel can't stall the editor. */
const MAX_SEGMENTS = 20_000;
const DEGREES = 180 / Math.PI;

function vertexSlope(field: TerrainField, col: number, row: number): number {
  const c0 = Math.max(0, col - 1);
  const c1 = Math.min(field.columns - 1, col + 1);
  const r0 = Math.max(0, row - 1);
  const r1 = Math.min(field.rows - 1, row + 1);
  const gx =
    (field.heightAt(c1, row) - field.heightAt(c0, row)) / ((c1 - c0) * field.cellSize || 1);
  const gz =
    (field.heightAt(col, r1) - field.heightAt(col, r0)) / ((r1 - r0) * field.cellSize || 1);
  return Math.atan(Math.hypot(gx, gz)) * DEGREES;
}

/** The higher of a cell's two diagonal midpoints. */
function cellMiddle(field: TerrainField, col: number, row: number): number {
  const a = (field.heightAt(col, row) + field.heightAt(col + 1, row + 1)) / 2;
  const b = (field.heightAt(col + 1, row) + field.heightAt(col, row + 1)) / 2;
  return Math.max(a, b);
}

/** A slope's colour, eased over 2° between bands. */
export function slopeColor(slope: number): [number, number, number] {
  const [walk, steep, cliff] = SLOPE_BANDS;
  const mix = (a: readonly number[], b: readonly number[], t: number) =>
    [0, 1, 2].map(i => a[i] + (b[i] - a[i]) * Math.min(1, Math.max(0, t))) as [
      number,
      number,
      number,
    ];
  if (slope < walk.below) return mix(walk.color, steep.color, (slope - walk.below + 1) / 2);
  return mix(steep.color, cliff.color, (slope - steep.below + 1) / 2);
}

/** A parcel's analysis mesh in its chunk's space (origin at its south-west corner), or null. */
export function analysisMesh(
  field: TerrainField,
  parcel: Coords,
  view: AnalysisView,
): ChunkMesh | null {
  if (!isAnalysisOn(view)) return null;
  const corner = chunkOrigin(field, parcel);
  const span = Math.round(PARCEL_SIZE / field.cellSize);
  const col0 = Math.round((corner.x - field.xOf(0)) / field.cellSize);
  const row0 = Math.round((corner.z - field.zOf(0)) / field.cellSize);
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const hole = (c: number, r: number) => (field.flags[field.cellIndex(c, r)] & CELL_HOLE) !== 0;

  if (view.slope) {
    for (let r = 0; r <= span; r++) {
      for (let c = 0; c <= span; c++) {
        const col = col0 + c;
        const row = row0 + r;
        positions.push(
          field.xOf(col) - corner.x,
          field.heightAt(col, row) + ANALYSIS_LIFT,
          field.zOf(row) - corner.z,
        );
        colors.push(...slopeColor(vertexSlope(field, col, row)), 1);
      }
    }
    const at = (c: number, r: number) => r * (span + 1) + c;
    for (let r = 0; r < span; r++) {
      for (let c = 0; c < span; c++) {
        const col = col0 + c;
        const row = row0 + r;
        if (hole(col, row)) continue;
        // A middle vertex as high as either diagonal: the ground may split the cell either
        // way, and the view must lie over both.
        const middle = positions.length / 3;
        positions.push(
          (field.xOf(col) + field.xOf(col + 1)) / 2 - corner.x,
          cellMiddle(field, col, row) + ANALYSIS_LIFT,
          (field.zOf(row) + field.zOf(row + 1)) / 2 - corner.z,
        );
        const around = [at(c, r), at(c, r + 1), at(c + 1, r + 1), at(c + 1, r)];
        const color = [0, 1, 2].map(i => around.reduce((sum, v) => sum + colors[v * 4 + i], 0) / 4);
        colors.push(...color, 1);
        for (let e = 0; e < 4; e++) indices.push(middle, around[e], around[(e + 1) % 4]);
      }
    }
  }

  const step = view.contours;
  if (step && step > 0) {
    let segments = 0;
    const ribbon = (ax: number, az: number, bx: number, bz: number, y: number, major: boolean) => {
      const dx = bx - ax;
      const dz = bz - az;
      const length = Math.hypot(dx, dz);
      if (length < 1e-6) return;
      const half = (major ? CONTOUR_WIDTH : CONTOUR_WIDTH / 2) / length;
      const nx = -dz * half;
      const nz = dx * half;
      const base = positions.length / 3;
      // A flat ribbon's sides reach up a slope: lift it by its own width.
      const lift = y + ANALYSIS_LIFT + CONTOUR_WIDTH;
      positions.push(
        ax + nx - corner.x,
        lift,
        az + nz - corner.z,
        ax - nx - corner.x,
        lift,
        az - nz - corner.z,
        bx - nx - corner.x,
        lift,
        bz - nz - corner.z,
        bx + nx - corner.x,
        lift,
        bz + nz - corner.z,
      );
      const shade = major ? 0.02 : 0.08;
      for (let i = 0; i < 4; i++) colors.push(shade, shade, shade, 1);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      segments++;
    };
    for (let r = 0; r < span && segments < MAX_SEGMENTS; r++) {
      for (let c = 0; c < span; c++) {
        const col = col0 + c;
        const row = row0 + r;
        if (hole(col, row)) continue;
        // Corners anticlockwise from south-west, then the cell's middle vertex: the same four
        // triangles the slope colours draw, so a line lies on them and not under them.
        const xs = [field.xOf(col), field.xOf(col + 1), field.xOf(col + 1), field.xOf(col)];
        const zs = [field.zOf(row), field.zOf(row), field.zOf(row + 1), field.zOf(row + 1)];
        const hs = [
          field.heightAt(col, row),
          field.heightAt(col + 1, row),
          field.heightAt(col + 1, row + 1),
          field.heightAt(col, row + 1),
        ];
        const low = Math.min(...hs);
        const high = Math.max(...hs);
        if (low === high) continue;
        const mx = (xs[0] + xs[1]) / 2;
        const mz = (zs[0] + zs[2]) / 2;
        const mh = cellMiddle(field, col, row);
        // A vertex exactly at a level counts as above it, so the line is drawn once.
        for (let k = Math.ceil(low / step); k * step <= high; k++) {
          const level = k * step;
          if (level <= 0) continue;
          const major = Math.round(level / step) % 5 === 0;
          for (let e = 0; e < 4; e++) {
            const tri: Array<[number, number, number]> = [
              [mx, mz, mh],
              [xs[e], zs[e], hs[e]],
              [xs[(e + 1) % 4], zs[(e + 1) % 4], hs[(e + 1) % 4]],
            ];
            const points: Array<[number, number]> = [];
            for (let i = 0; i < 3; i++) {
              const [ax, az, ah] = tri[i];
              const [bx, bz, bh] = tri[(i + 1) % 3];
              if (ah < level === bh < level) continue;
              const t = (level - ah) / (bh - ah);
              points.push([ax + (bx - ax) * t, az + (bz - az) * t]);
            }
            if (points.length === 2) {
              ribbon(points[0][0], points[0][1], points[1][0], points[1][1], level, major);
            }
          }
        }
      }
    }
  }
  if (indices.length === 0) return null;
  const count = positions.length / 3;
  const normals = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) normals[i * 3 + 1] = 1;
  return {
    positions: new Float32Array(positions),
    normals,
    indices: new Uint32Array(indices),
    colors: new Float32Array(colors),
  };
}

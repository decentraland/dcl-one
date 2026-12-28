import type { Coords, TerrainField } from './field';
import { CELL_HOLE, PARCEL_SIZE } from './field';
import type { GrassSettings, TerrainSettings } from './codec';
import { CHUNK_DIR, grassChunkPath } from './codec';
import type { GlbMaterial } from './glb';
import { contentHash, writeGlb } from './glb';
import { VISIBLE_LIFT, chunkOrigin, srgbToLinear } from './mesh';
import { isUnderWater, waterLevels } from './water';
import { fetchBytes } from './fetch-bytes';
import { groundColorOf } from './layers';
import grassCard from './textures/grass-card.png';

/**
 * Grass as cards: tufts of two crossed quads with a cut-out picture of blades, placed at
 * bake from the density painted per cell, on the layers grass grows on. Each parcel's
 * tufts are one model file with one material, and never more triangles than the budget:
 * over it, every cell's density is thinned by the same factor.
 */

/** Beside the grass files: a model's picture may not be reached through `..`. */
export const GRASS_CARD_PATH = `${CHUNK_DIR}/grass/grass-card.png`;
export const GRASS_CARD_URL: string = grassCard;

/** Tufts a square metre holds at full density. */
export const TUFTS_PER_SQUARE_METRE = 4;
/** Triangles a tuft draws: two quads of two triangles. */
export const TUFT_TRIANGLES = 4;
/** Tufts sink this far, so their cut-off bases never float on a slope. */
const SINK = 0.04;

export type BakedGrass = { path: string; bytes: Uint8Array; triangles: number };

/** The card picture's mean linear colour: the blades' own green, which a vertex colour multiplies. */
const CARD_COLOR = [0.551, 0.702, 0.447];
/**
 * How much lighter than the ground a blade matching it is drawn, past the foot's shade: just
 * enough to read as grass on it rather than as the same flat colour.
 */
const BLADE_LIFT = 1.4;

/** Whether blades differ in colour by layer, carried in their vertex colours. */
const colorsByLayer = (grass: GrassSettings) =>
  grass.matchGround || (!!grass.layerColors && Object.keys(grass.layerColors).length > 0);

export const grassMaterial = (grass: GrassSettings): GlbMaterial => ({
  name: 'terrain_grass',
  baseColor: colorsByLayer(grass)
    ? [1, 1, 1, 1]
    : ([...grass.color, 1] as [number, number, number, number]),
  roughness: 0.9,
  metallic: 0,
  texture: { uri: 'grass-card.png', mimeType: 'image/png' },
  alphaMode: 'MASK',
  alphaCutoff: 0.5,
  doubleSided: true,
});

/**
 * The vertex colour of the blades on a layer, or null when the material's colour serves
 * them all: a layer's own grass colour first, then the ground's when blades match it, then
 * the grass colour.
 */
export function bladeColor(
  grass: GrassSettings,
  layer: { id: string; texture: string; color?: [number, number, number] } | undefined,
): [number, number, number] | null {
  if (!colorsByLayer(grass)) return null;
  const own = layer && grass.layerColors?.[layer.id];
  if (own) return own;
  const ground = grass.matchGround && layer ? groundColorOf(layer) : null;
  if (!ground) return grass.color;
  // Over the card's own green, so the blade shows the ground's colour, a little lighter.
  return [0, 1, 2].map(i => Math.min(1, (ground[i] / CARD_COLOR[i]) * BLADE_LIFT)) as [
    number,
    number,
    number,
  ];
}

/** A number in 0..1 from a cell and a counter, the same every bake. */
function hash(a: number, b: number, c: number): number {
  let h = Math.imul(a, 0x27d4eb2d) ^ Math.imul(b, 0x165667b1) ^ Math.imul(c + 1, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** The cells of a parcel grass may grow in, with how many tufts each would hold unthinned. */
function grassCells(field: TerrainField, parcel: Coords, settings: TerrainSettings) {
  const growsOn = new Set(
    settings.grass.layers
      .map(id => settings.layers.findIndex(l => l.id === id))
      .filter(i => i >= 0),
  );
  const perCell = TUFTS_PER_SQUARE_METRE * field.cellSize * field.cellSize;
  const span = Math.round(PARCEL_SIZE / field.cellSize);
  const corner = chunkOrigin(field, parcel);
  const col0 = Math.round((corner.x - field.xOf(0)) / field.cellSize);
  const row0 = Math.round((corner.z - field.zOf(0)) / field.cellSize);
  const levels =
    settings.grass.avoidWater && settings.water.length > 0
      ? waterLevels(field, settings.water)
      : null;
  const cells: Array<{ col: number; row: number; tufts: number; layer: number }> = [];
  for (let r = 0; r < span; r++) {
    for (let c = 0; c < span; c++) {
      const col = col0 + c;
      const row = row0 + r;
      if (col < 0 || row < 0 || col >= field.cellColumns || row >= field.cellRows) continue;
      const cell = field.cellIndex(col, row);
      const density = field.grass[cell];
      if (density === 0 || field.flags[cell] & CELL_HOLE) continue;
      if (!growsOn.has(field.paint[cell])) continue;
      if (
        levels &&
        isUnderWater(
          field,
          levels,
          field.xOf(col) + field.cellSize / 2,
          field.zOf(row) + field.cellSize / 2,
        )
      )
        continue;
      cells.push({ col, row, tufts: (density / 255) * perCell, layer: field.paint[cell] });
    }
  }
  return cells;
}

/** Triangles a parcel's grass would draw before the budget thins it. */
export function grassDemand(field: TerrainField, parcel: Coords, settings: TerrainSettings) {
  return grassCells(field, parcel, settings).reduce((n, c) => n + c.tufts, 0) * TUFT_TRIANGLES;
}

/**
 * A parcel's grass as a model file, from the field as the bake reads it (`bakeField`), or
 * null when nothing grows there.
 */
export function bakeGrass(
  field: TerrainField,
  parcel: Coords,
  settings: TerrainSettings,
): BakedGrass | null {
  const grass = settings.grass;
  const cells = grassCells(field, parcel, settings);
  const wanted = cells.reduce((n, c) => n + c.tufts, 0);
  if (wanted <= 0 || grass.budget <= 0) return null;
  const thin = Math.min(1, grass.budget / TUFT_TRIANGLES / wanted);
  const most = Math.floor(grass.budget / TUFT_TRIANGLES);

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const corner = chunkOrigin(field, parcel);
  let tufts = 0;
  // With colours per layer the material is white and each blade carries its layer's colour.
  const colorOf = (layer: number): readonly number[] =>
    bladeColor(grass, settings.layers[layer]) ?? [1, 1, 1];

  for (const { col, row, tufts: expected, layer } of cells) {
    const blade = colorOf(layer);
    const share = expected * thin;
    const count = Math.floor(share) + (hash(col, row, 0) < share % 1 ? 1 : 0);
    for (let k = 0; k < count && tufts < most; k++) {
      const x = field.xOf(col) + hash(col, row, 3 * k + 1) * field.cellSize;
      const z = field.zOf(row) + hash(col, row, 3 * k + 2) * field.cellSize;
      const turn = hash(col, row, 3 * k + 3) * Math.PI;
      const height = grass.height * (0.75 + 0.5 * hash(row, col, k + 7));
      const half = height * 0.5;
      const y = field.sample(x, z) + VISIBLE_LIFT - SINK;
      // The ground's tint at the tuft's foot carries into its blades.
      const v = field.vertexNear(x, z);
      const tint = [0, 1, 2].map(
        i => (v >= 0 ? srgbToLinear(field.tint[v * 3 + i]) : 1) * blade[i],
      );
      for (let q = 0; q < 2; q++) {
        const a = turn + (q * Math.PI) / 2;
        const dx = Math.cos(a) * half;
        const dz = Math.sin(a) * half;
        const base = positions.length / 3;
        const lx = x - corner.x;
        const lz = z - corner.z;
        positions.push(
          lx - dx,
          y,
          lz - dz,
          lx + dx,
          y,
          lz + dz,
          lx + dx,
          y + height + SINK,
          lz + dz,
          lx - dx,
          y + height + SINK,
          lz - dz,
        );
        // Normals point up, so a card lights like the ground beside it from every side.
        for (let i = 0; i < 4; i++) normals.push(0, 1, 0);
        uvs.push(0, 1, 1, 1, 1, 0, 0, 0);
        for (let i = 0; i < 4; i++) {
          // Darker at the foot, where blades shade each other.
          const shade = i < 2 ? 0.7 : 1.1;
          colors.push(
            Math.min(1, tint[0] * shade),
            Math.min(1, tint[1] * shade),
            Math.min(1, tint[2] * shade),
            1,
          );
        }
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
      tufts++;
    }
  }
  if (tufts === 0) return null;
  const bytes = writeGlb([
    {
      name: 'grass',
      mesh: {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        indices: new Uint32Array(indices),
        uvs: new Float32Array(uvs),
        colors: new Float32Array(colors),
      },
      material: grassMaterial(grass),
    },
  ]);
  return {
    path: grassChunkPath(parcel, contentHash(bytes)),
    bytes,
    triangles: tufts * TUFT_TRIANGLES,
  };
}

export async function grassCardBytes(): Promise<Uint8Array> {
  return fetchBytes(GRASS_CARD_URL);
}

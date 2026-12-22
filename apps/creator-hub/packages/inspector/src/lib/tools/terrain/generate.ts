import type { Coords } from './field';
import type { TerrainField } from './field';
import { CELL_HAND, CELL_LOCK, parcelKey } from './field';
import { fbm } from './noise';

/** Rolling ground from noise: `height` metres from its lowest to its highest point. */
export type HillsRecipe = {
  kind: 'hills';
  height: number;
  /** Metres across the largest hills. */
  size: number;
  /** 0..1: how much smaller bumps show on the large ones. */
  roughness: number;
  seed: number;
  /** Height of the lowest ground, metres. */
  base: number;
};

/** A grey image as heights: black is `low`, white is `high`. */
export type HeightmapRecipe = {
  kind: 'heightmap';
  image: GreyImage;
  low: number;
  high: number;
  /** `stretch` fits the whole image to the scene; `crop` keeps its shape, centred. */
  fit: 'stretch' | 'crop';
  /** Passes of a 3 × 3 blur, 0..3, for images with visible steps. */
  smooth: number;
};

export const PRESETS = ['flat', 'rolling', 'valley', 'island'] as const;
export type Preset = (typeof PRESETS)[number];

export type PresetRecipe = { kind: 'preset'; preset: Preset; seed: number };

export type GenerateRecipe = HillsRecipe | HeightmapRecipe | PresetRecipe;

/** Row-major greys in 0..1, the first row the image's top. */
export type GreyImage = {
  width: number;
  height: number;
  data: Float32Array;
  /** A PNG's text chunks, by keyword. */
  text?: Record<string, string>;
};

/**
 * New heights for every field vertex, the paint layer of every cell if it sets one, and
 * the level of a sea around the ground if it makes one.
 */
export type Generated = { heights: Float32Array; paint?: Uint8Array; sea?: number };

/**
 * The island preset, in metres at full height: the sea level, the hill's top on a one-parcel
 * scene (it grows with the scene's width), and how far below the sea the bed starts at the
 * shore before it falls to 0 m at the scene's edge.
 */
export const ISLAND = { sea: 1.6, top: 5.5, shelf: 0.25 } as const;

/** Half the width of a one-parcel scene, metres: the size the island's hill is drawn for. */
const ONE_PARCEL_HALF = 8;

/** How far above the sea the island's sandy shore reaches, metres. */
const BEACH = 0.5;

/** Layer numbers of the starter layers a preset paints with. */
const GRASS = 0;
const DIRT = 1;
const ROCK = 2;
const SAND = 3;

export function generate(field: TerrainField, recipe: GenerateRecipe): Generated {
  switch (recipe.kind) {
    case 'hills':
      return { heights: hills(field, recipe) };
    case 'heightmap':
      return { heights: fromImage(field, recipe) };
    case 'preset':
      return preset(field, recipe);
  }
}

function hills(field: TerrainField, { height, size, roughness, seed, base }: HillsRecipe) {
  const heights = new Float32Array(field.heights.length);
  const octaves = 5;
  let min = Infinity;
  let max = -Infinity;
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      const value = fbm(
        field.xOf(col),
        field.zOf(row),
        seed,
        Math.max(1, size),
        octaves,
        roughness,
      );
      heights[field.index(col, row)] = value;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  const range = max - min || 1;
  for (let i = 0; i < heights.length; i++) {
    heights[i] = base + ((heights[i] - min) / range) * height;
  }
  return heights;
}

/** The image's grey at a point given in 0..1 across and down it, bilinearly. */
export function greyAt(image: GreyImage, u: number, v: number): number {
  const x = Math.min(image.width - 1, Math.max(0, u * (image.width - 1)));
  const y = Math.min(image.height - 1, Math.max(0, v * (image.height - 1)));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(image.width - 1, x0 + 1);
  const y1 = Math.min(image.height - 1, y0 + 1);
  const tx = x - x0;
  const ty = y - y0;
  const at = (px: number, py: number) => image.data[py * image.width + px];
  return (
    (at(x0, y0) * (1 - tx) + at(x1, y0) * tx) * (1 - ty) +
    (at(x0, y1) * (1 - tx) + at(x1, y1) * tx) * ty
  );
}

/**
 * The image's grey at a scene position, the image laid over the whole grid: stretched to
 * it, or cropped (the image covers the scene's longer side at its own aspect, centred).
 * The image's top is the scene's north edge.
 */
export function imageOverField(
  field: TerrainField,
  image: GreyImage,
  fit: 'stretch' | 'crop',
): (x: number, z: number) => number {
  const x0 = field.xOf(0);
  const z0 = field.zOf(0);
  const spanX = field.xOf(field.columns - 1) - x0;
  const spanZ = field.zOf(field.rows - 1) - z0;
  let scaleU = 1;
  let scaleV = 1;
  if (fit === 'crop') {
    const sceneAspect = spanX / spanZ;
    const imageAspect = image.width / image.height;
    if (imageAspect > sceneAspect) scaleU = sceneAspect / imageAspect;
    else scaleV = imageAspect / sceneAspect;
  }
  return (x, z) =>
    greyAt(image, 0.5 + ((x - x0) / spanX - 0.5) * scaleU, 0.5 + (0.5 - (z - z0) / spanZ) * scaleV);
}

function fromImage(field: TerrainField, { image, low, high, fit, smooth }: HeightmapRecipe) {
  const heights = new Float32Array(field.heights.length);
  const grey = imageOverField(field, image, fit);
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      heights[field.index(col, row)] = low + grey(field.xOf(col), field.zOf(row)) * (high - low);
    }
  }
  return blur(field, heights, Math.round(Math.min(3, Math.max(0, smooth))));
}

/**
 * Paint a layer where an image is light: each cell whose grey (laid over the scene as a
 * heightmap is) reaches `threshold` takes the layer, as hand paint; darker cells keep
 * what they had. Locked cells are left alone. Returns the parcels it changed.
 */
export function paintFromImage(
  field: TerrainField,
  layer: number,
  { image, fit, threshold }: { image: GreyImage; fit: 'stretch' | 'crop'; threshold: number },
): Coords[] {
  const grey = imageOverField(field, image, fit);
  const changed = new Map<string, Coords>();
  for (let row = 0; row < field.cellRows; row++) {
    for (let col = 0; col < field.cellColumns; col++) {
      if (!field.ownsCell(col, row)) continue;
      const i = field.cellIndex(col, row);
      if (field.flags[i] & CELL_LOCK) continue;
      const x = field.xOf(col) + field.cellSize / 2;
      const z = field.zOf(row) + field.cellSize / 2;
      if (grey(x, z) < threshold) continue;
      const flags = field.flags[i] | CELL_HAND;
      if (field.paint[i] === layer && field.flags[i] === flags) continue;
      field.paint[i] = layer;
      field.flags[i] = flags;
      const parcel = field.parcelOfCell(col, row);
      changed.set(parcelKey(parcel), parcel);
    }
  }
  return [...changed.values()];
}

function blur(field: TerrainField, heights: Float32Array, passes: number): Float32Array {
  let current = heights;
  for (let pass = 0; pass < passes; pass++) {
    const next = new Float32Array(current.length);
    for (let row = 0; row < field.rows; row++) {
      for (let col = 0; col < field.columns; col++) {
        let sum = 0;
        let count = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const c = col + dc;
            const r = row + dr;
            if (c < 0 || r < 0 || c >= field.columns || r >= field.rows) continue;
            sum += current[field.index(c, r)];
            count++;
          }
        }
        next[field.index(col, row)] = sum / count;
      }
    }
    current = next;
  }
  return current;
}

/** Metres from the scene's middle to the middle of its nearest side. */
function halfWidth(field: TerrainField): number {
  const cx = (field.xOf(0) + field.xOf(field.columns - 1)) / 2;
  const cz = (field.zOf(0) + field.zOf(field.rows - 1)) / 2;
  return Math.max(1, Math.min(field.xOf(field.columns - 1) - cx, field.zOf(field.rows - 1) - cz));
}

/** Distance from the scene's middle, 0 there and 1 at the nearest side's middle. */
function centreDistance(field: TerrainField, col: number, row: number): number {
  const cx = (field.xOf(0) + field.xOf(field.columns - 1)) / 2;
  const cz = (field.zOf(0) + field.zOf(field.rows - 1)) / 2;
  return Math.hypot(field.xOf(col) - cx, field.zOf(row) - cz) / halfWidth(field);
}

const smoothstep = (t: number) => {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
};

function preset(field: TerrainField, { preset: kind, seed }: PresetRecipe): Generated {
  const heights = new Float32Array(field.heights.length);
  const scale = Math.min(1, field.maxHeight / 12);
  const noise = (col: number, row: number, size: number) =>
    fbm(field.xOf(col), field.zOf(row), seed, size, 4, 0.45);
  // The island keeps its shape on a wider scene: its hill grows with the width, within the
  // scene's height limit.
  const islandTop = Math.min(
    ISLAND.top * scale * Math.max(1, halfWidth(field) / ONE_PARCEL_HALF),
    field.maxHeight / 2,
  );
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      const d = centreDistance(field, col, row);
      let h = 0;
      switch (kind) {
        case 'flat':
          h = 0;
          break;
        case 'rolling':
          h = 1 + noise(col, row, 14) * 4 * scale;
          break;
        case 'valley':
          // Ground at 3 m that falls to a pond bed in the middle.
          h = 3 * scale + noise(col, row, 12) * 2 * scale - 2.6 * scale * (1 - smoothstep(d / 0.6));
          break;
        case 'island': {
          // A sea bed just under the sea at the shore that falls to 0 m towards the scene's
          // edge; a flat beach a little above the sea out to half way; a hill in the middle.
          const sea = ISLAND.sea * scale;
          const beach = (ISLAND.sea + BEACH / 2) * scale;
          const bed = (sea - ISLAND.shelf * scale) * (1 - smoothstep((d - 0.55) / 0.55));
          const land = 1 - smoothstep((d - 0.5) / 0.25);
          const hill = 1 - smoothstep(d / 0.5);
          h =
            bed +
            (beach - bed) * land +
            (islandTop - beach) * hill * hill +
            (noise(col, row, 8) - 0.5) * 0.4 * scale;
          break;
        }
      }
      heights[field.index(col, row)] = Math.max(0, h);
    }
  }
  if (kind === 'flat') return { heights };
  const sea = kind === 'island' ? ISLAND.sea * scale : undefined;
  return { heights, paint: paintBySlope(field, heights, kind, sea), sea };
}

/**
 * Starter-layer paint for a preset's ground: rock on steep slopes, sand under an island's
 * sea and on its shore, dirt at the bottom of a valley, grass elsewhere.
 */
function paintBySlope(
  field: TerrainField,
  heights: Float32Array,
  kind: Preset,
  sea = 0,
): Uint8Array {
  const paint = new Uint8Array(field.paint.length);
  const h = (col: number, row: number) => heights[field.index(col, row)];
  for (let row = 0; row < field.cellRows; row++) {
    for (let col = 0; col < field.cellColumns; col++) {
      const corners = [h(col, row), h(col + 1, row), h(col, row + 1), h(col + 1, row + 1)];
      const mean = corners.reduce((a, b) => a + b, 0) / 4;
      const slope =
        Math.hypot(
          (corners[1] + corners[3] - corners[0] - corners[2]) / 2,
          (corners[2] + corners[3] - corners[0] - corners[1]) / 2,
        ) / field.cellSize;
      let layer = GRASS;
      if (kind === 'island' && mean < sea + BEACH) layer = SAND;
      else if (slope > 0.8) layer = ROCK;
      else if (kind === 'valley' && mean < 1) layer = DIRT;
      paint[field.cellIndex(col, row)] = layer;
    }
  }
  return paint;
}

/** An RGBA picture, row-major from its top. */
export type HeightPicture = { width: number; height: number; pixels: Uint8ClampedArray };

/** Longest side of a {@link heightPicture}, pixels. */
const PICTURE_SIDE = 192;

/**
 * The field's heights seen from above, north up, black at `low` and white at `high`, over
 * the scene's whole footprint; ground outside the scene's parcels is left clear. Drawn from
 * the heights themselves, so it shows exactly what applying gives, edges and all.
 */
export function heightPicture(field: TerrainField, low: number, high: number): HeightPicture {
  const x0 = field.xOf(0);
  const z0 = field.zOf(0);
  const spanX = field.xOf(field.columns - 1) - x0;
  const spanZ = field.zOf(field.rows - 1) - z0;
  const scale = PICTURE_SIDE / Math.max(spanX, spanZ);
  const width = Math.max(1, Math.round(spanX * scale));
  const height = Math.max(1, Math.round(spanZ * scale));
  const pixels = new Uint8ClampedArray(width * height * 4);
  const range = high - low || 1;
  for (let py = 0; py < height; py++) {
    const z = z0 + spanZ * (1 - (py + 0.5) / height);
    for (let px = 0; px < width; px++) {
      const x = x0 + spanX * ((px + 0.5) / width);
      if (!field.containsPoint(x, z)) continue;
      const grey = Math.round(((field.sample(x, z) - low) / range) * 255);
      pixels.set([grey, grey, grey, 255], (py * width + px) * 4);
    }
  }
  return { width, height, pixels };
}

import type { PaintLayer } from './codec';
import type { Coords, TerrainField } from './field';
import { CELLS_PER_PARCEL, MAX_PAINT_LAYERS } from './field';
import { contentHash } from './glb';
import type { ImageInfo } from './image';
import { TEXTURE_DIR } from './paths';

/** Longest layer name the panel accepts. */
export const MAX_LAYER_NAME = 32;

/** Each parcel of the field and the paint bytes of its cells, in row order. */
function* parcelCells(field: TerrainField): Generator<{ parcel: Coords; cells: number[] }> {
  for (const parcel of field.layout.parcels) {
    const { col, row } = field.parcelOrigin(parcel);
    const cells: number[] = [];
    for (let j = 0; j < CELLS_PER_PARCEL; j++) {
      for (let i = 0; i < CELLS_PER_PARCEL; i++) cells.push(field.cellIndex(col + i, row + j));
    }
    yield { parcel, cells };
  }
}

/** The parcels with at least one cell painted with `layer`. */
export function parcelsUsingLayer(field: TerrainField, layer: number): Coords[] {
  const found: Coords[] = [];
  for (const { parcel, cells } of parcelCells(field)) {
    if (cells.some(cell => field.paint[cell] === layer)) found.push(parcel);
  }
  return found;
}

/**
 * Drop a layer from the paint: its cells show the first layer and later layers move down
 * one. Returns the parcels whose paint bytes changed.
 */
export function removePaintLayer(field: TerrainField, layer: number): Coords[] {
  const changed: Coords[] = [];
  for (const { parcel, cells } of parcelCells(field)) {
    let touched = false;
    for (const cell of cells) {
      const painted = field.paint[cell];
      if (painted < layer) continue;
      field.paint[cell] = painted === layer ? 0 : painted - 1;
      touched = true;
    }
    if (touched) changed.push(parcel);
  }
  return changed;
}

/**
 * Paint naming a layer the settings don't have becomes the first layer, as the bake
 * already draws it, so the next save writes what the models show.
 */
export function clampPaint(field: TerrainField, layerCount: number): void {
  for (let i = 0; i < field.paint.length; i++) {
    if (field.paint[i] >= layerCount) field.paint[i] = 0;
  }
}

/** An id no layer has yet: `layer-2`, `layer-3`, … */
export function newLayerId(layers: PaintLayer[]): string {
  for (let n = layers.length + 1; ; n++) {
    const id = `layer-${n}`;
    if (!layers.some(l => l.id === id)) return id;
  }
}

/** A layer name as the panel may set it, or null when it is empty. */
export function cleanLayerName(name: string): string | null {
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, MAX_LAYER_NAME);
  return clean.length > 0 ? clean : null;
}

/**
 * Where a layer's own texture goes: named after the layer and the image's content, so a
 * new image is a new file that undo can point back to.
 */
export function layerTexturePath(layerId: string, bytes: Uint8Array, info: ImageInfo): string {
  return `${TEXTURE_DIR}/${layerId}-${contentHash(bytes)}.${info.format}`;
}

export const canAddLayer = (layers: PaintLayer[]) => layers.length < MAX_PAINT_LAYERS;
export const canRemoveLayer = (layers: PaintLayer[]) => layers.length > 1;

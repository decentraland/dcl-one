import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TerrainField, cellsPerParcel, LEGACY_CELL_SIZE } from './field';
import { readImageInfo, textureProblem } from './image';
import {
  clampPaint,
  cleanLayerName,
  layerTexturePath,
  newLayerId,
  parcelsUsingLayer,
  removePaintLayer,
} from './layer-edits';
import { isLayerTexturePath } from './codec';

/** A PNG's signature and IHDR chunk: enough for its size to be read. */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(
    [...'IHDR'].map(c => c.charCodeAt(0)),
    12,
  );
  const dv = new DataView(bytes.buffer);
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  return bytes;
}

/** A JPEG with an APP0 segment before its baseline frame header. */
function jpegHeader(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  ]);
}

const twoParcels = {
  base: { x: 0, y: 0 },
  parcels: [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
  ],
};

/** Paint one cell of a parcel. */
const paintCell = (field: TerrainField, parcel: { x: number; y: number }, layer: number) => {
  const { col, row } = field.parcelOrigin(parcel);
  field.paint[field.cellIndex(col + 3, row + 3)] = layer;
};

describe('layer textures', () => {
  describe('when reading an image', () => {
    it('should read a PNG and a JPEG size', () => {
      expect(readImageInfo(pngHeader(512, 256))).toEqual({
        format: 'png',
        width: 512,
        height: 256,
      });
      expect(readImageInfo(jpegHeader(1024, 128))).toEqual({
        format: 'jpg',
        width: 1024,
        height: 128,
      });
    });

    it('should read nothing from other files or a truncated one', () => {
      expect(readImageInfo(new TextEncoder().encode('GIF89a......'))).toBeNull();
      expect(readImageInfo(pngHeader(8, 8).subarray(0, 20))).toBeNull();
      expect(readImageInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBeNull();
    });
  });

  describe('when checking an image against the texture rules', () => {
    it('should accept power-of-two sides up to 1024 pixels', () => {
      expect(textureProblem('a.png', pngHeader(1024, 1024))).toBeNull();
      expect(textureProblem('a.jpg', jpegHeader(256, 512))).toBeNull();
    });

    it('should say when a side is over 1024 pixels', () => {
      expect(textureProblem('big.png', pngHeader(2048, 2048))).toBe(
        'big.png is 2048 × 2048 pixels; textures can be at most 1024 pixels on a side.',
      );
    });

    it('should say when a side is not a power of two', () => {
      expect(textureProblem('odd.jpg', jpegHeader(1000, 512))).toBe(
        'odd.jpg is 1000 × 512 pixels; each side must be a power of two, such as 256, 512 or 1024.',
      );
    });

    it('should say when the file is not a PNG or JPEG', () => {
      expect(textureProblem('photo.webp', new Uint8Array([1, 2, 3]))).toBe(
        'photo.webp is not a PNG or JPEG image.',
      );
    });

    it.each(['grass', 'dirt', 'rock', 'sand'])('should accept the starter %s texture', id => {
      const bytes = new Uint8Array(readFileSync(join(__dirname, 'textures', `${id}.jpg`)));
      expect(textureProblem(`${id}.jpg`, bytes)).toBeNull();
    });
  });

  describe('when naming a layer texture', () => {
    it('should name it after the layer and its content, as terrain.json accepts', () => {
      const a = pngHeader(64, 64);
      const path = layerTexturePath('grass', a, readImageInfo(a)!);
      expect(path).toMatch(/^assets\/terrain\/chunks\/textures\/grass-[0-9a-f]{8}\.png$/);
      expect(isLayerTexturePath(path)).toBe(true);
      expect(layerTexturePath('grass', pngHeader(128, 64), readImageInfo(a)!)).not.toBe(path);
    });

    it('should save a JPEG as .jpg', () => {
      const bytes = jpegHeader(64, 64);
      expect(layerTexturePath('rock', bytes, readImageInfo(bytes)!)).toMatch(/\.jpg$/);
    });
  });

  describe('when editing layers', () => {
    it('should give a new layer an id no layer has', () => {
      const layer = (id: string) => ({ id, name: id, texture: '' });
      expect(newLayerId([layer('grass'), layer('dirt')])).toBe('layer-3');
      expect(newLayerId([layer('layer-2'), layer('dirt')])).toBe('layer-3');
      expect(newLayerId([layer('a'), layer('layer-3'), layer('b')])).toBe('layer-4');
    });

    it('should tidy a layer name and refuse an empty one', () => {
      expect(cleanLayerName('  Wet   sand ')).toBe('Wet sand');
      expect(cleanLayerName('   ')).toBeNull();
      expect(cleanLayerName('x'.repeat(50))).toHaveLength(32);
    });

    it('should find the parcels painted with a layer', () => {
      const field = new TerrainField(twoParcels);
      paintCell(field, { x: 1, y: 0 }, 2);
      expect(parcelsUsingLayer(field, 2)).toEqual([{ x: 1, y: 0 }]);
      expect(parcelsUsingLayer(field, 0)).toHaveLength(2);
      expect(parcelsUsingLayer(field, 3)).toEqual([]);
    });

    it('should show a removed layer as the first and move later layers down', () => {
      const field = new TerrainField(twoParcels);
      paintCell(field, { x: 0, y: 0 }, 1);
      paintCell(field, { x: 1, y: 0 }, 3);
      const changed = removePaintLayer(field, 1);
      expect(changed).toEqual(twoParcels.parcels);
      expect(parcelsUsingLayer(field, 2)).toEqual([{ x: 1, y: 0 }]);
      expect(parcelsUsingLayer(field, 1)).toEqual([]);
      expect(parcelsUsingLayer(field, 3)).toEqual([]);
    });

    it('should report only the parcels whose paint changed', () => {
      const field = new TerrainField(twoParcels);
      paintCell(field, { x: 1, y: 0 }, 2);
      expect(removePaintLayer(field, 2)).toEqual([{ x: 1, y: 0 }]);
      expect(field.paint.every(p => p === 0)).toBe(true);
    });

    it('should turn paint naming a missing layer into the first layer', () => {
      const field = new TerrainField(twoParcels);
      paintCell(field, { x: 0, y: 0 }, 3);
      paintCell(field, { x: 1, y: 0 }, 1);
      clampPaint(field, 2);
      expect(parcelsUsingLayer(field, 3)).toEqual([]);
      expect(parcelsUsingLayer(field, 1)).toEqual([{ x: 1, y: 0 }]);
      const cells = cellsPerParcel(LEGACY_CELL_SIZE);
      expect(field.paint.length).toBe(2 * cells * cells);
    });
  });
});

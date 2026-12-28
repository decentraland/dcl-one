import { describe, expect, it } from 'vitest';

import { isPlainTexture, nearestTextureSide, textureSizeFor } from './image';

/** A PNG's signature and IHDR chunk with a bit depth and colour type. */
const png = (width: number, height: number, depth = 8, colour = 2) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(
    [...'IHDR'].map(c => c.charCodeAt(0)),
    12,
  );
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  bytes[24] = depth;
  bytes[25] = colour;
  return bytes;
};

/** A JPEG's start and one frame header of the given kind and component count. */
const jpeg = (frame: number, components: number) =>
  new Uint8Array([0xff, 0xd8, 0xff, frame, 0, 17, 8, 1, 0, 1, 0, components, 0, 0, 0, 0, 0]);

describe('layer textures', () => {
  it('rounds each side to the nearest power of two, at most 1024', () => {
    expect(nearestTextureSide(1000)).toBe(1024);
    expect(nearestTextureSide(700)).toBe(512);
    expect(nearestTextureSide(4096)).toBe(1024);
    expect(nearestTextureSide(300)).toBe(256);
    expect(textureSizeFor(1920, 1080)).toEqual({ width: 1024, height: 1024 });
    expect(textureSizeFor(640, 200)).toEqual({ width: 512, height: 256 });
  });

  it('keeps 8-bit RGB or RGBA PNGs and baseline JPEGs as they are', () => {
    expect(isPlainTexture(png(512, 512))).toBe(true);
    expect(isPlainTexture(png(512, 512, 8, 6))).toBe(true);
    expect(isPlainTexture(jpeg(0xc0, 3))).toBe(true);
  });

  it('re-encodes 16-bit, palette and grey PNGs, and progressive or CMYK JPEGs', () => {
    expect(isPlainTexture(png(512, 512, 16, 2))).toBe(false);
    expect(isPlainTexture(png(512, 512, 8, 3))).toBe(false);
    expect(isPlainTexture(png(512, 512, 8, 0))).toBe(false);
    expect(isPlainTexture(jpeg(0xc2, 3))).toBe(false);
    expect(isPlainTexture(jpeg(0xc0, 4))).toBe(false);
  });
});

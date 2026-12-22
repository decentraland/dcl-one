import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { resizeTexture } from '../src/modules/optimizer/resize';

type Pixel = [number, number, number, number];

/** An RGBA PNG whose pixel at each place is what `at` says. */
async function rgba(width: number, height: number, at: (x: number, y: number) => Pixel) {
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(at(x, y), (y * width + x) * 4);
  }
  return sharp(raw, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

async function pixelsOf(image: Buffer): Promise<Pixel[]> {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  expect(info.channels).toBe(4);
  const pixels: Pixel[] = [];
  for (let offset = 0; offset < data.length; offset += 4) {
    pixels.push([data[offset], data[offset + 1], data[offset + 2], data[offset + 3]]);
  }
  return pixels;
}

// Opaque red on the left, fully transparent green on the right.
const redBesideHiddenGreen = () => rgba(16, 4, x => (x < 8 ? [255, 0, 0, 255] : [0, 255, 0, 0]));

describe('resizeTexture', () => {
  describe('when a PNG is resized', () => {
    it('should come back as a PNG of exactly the size asked for', async () => {
      const input = await rgba(508, 510, () => [10, 20, 30, 255]);

      const metadata = await sharp(await resizeTexture(input, 512, 256, 'data')).metadata();

      expect(metadata).toMatchObject({ format: 'png', width: 512, height: 256 });
    });
  });

  describe('when a JPEG is resized', () => {
    it('should come back as a JPEG of the size asked for', async () => {
      const input = await sharp(await rgba(64, 64, () => [10, 20, 30, 255]))
        .jpeg()
        .toBuffer();

      const metadata = await sharp(await resizeTexture(input, 32, 32, 'data')).metadata();

      expect(metadata).toMatchObject({ format: 'jpeg', width: 32, height: 32 });
    });
  });

  describe('when the alpha of the texture is data', () => {
    it('should keep the colour of fully transparent pixels', async () => {
      const input = await rgba(16, 16, () => [200, 100, 50, 0]);

      const pixels = await pixelsOf(await resizeTexture(input, 8, 8, 'data'));

      expect(pixels).toHaveLength(64);
      expect(new Set(pixels.map(pixel => pixel.join()))).toEqual(new Set(['200,100,50,0']));
    });

    it('should keep the colour of pixels whose alpha is low', async () => {
      const input = await rgba(16, 16, () => [200, 100, 50, 1]);

      const pixels = await pixelsOf(await resizeTexture(input, 8, 8, 'data'));

      expect(new Set(pixels.map(pixel => pixel.join()))).toEqual(new Set(['200,100,50,1']));
    });

    it('should resize the alpha channel like any other', async () => {
      const input = await rgba(16, 4, x => [50, 50, 50, x < 8 ? 255 : 0]);

      const pixels = await pixelsOf(await resizeTexture(input, 8, 2, 'data'));

      expect(pixels[0][3]).toBe(255);
      expect(pixels[7][3]).toBe(0);
      expect(new Set(pixels.map(([red]) => red))).toEqual(new Set([50]));
    });

    it('should keep the grey of a transparent texture of one colour channel and alpha', async () => {
      const raw = Buffer.alloc(16 * 16 * 2);
      for (let offset = 0; offset < raw.length; offset += 2) raw.set([180, 0], offset);
      const input = await sharp(raw, { raw: { width: 16, height: 16, channels: 2 } })
        .png()
        .toBuffer();

      const output = await resizeTexture(input, 8, 8, 'data');
      const { data, info } = await sharp(output).raw().toBuffer({ resolveWithObject: true });

      expect(info).toMatchObject({ width: 8, height: 8 });
      expect(data[0]).toBe(180);
      expect(data[info.channels - 1]).toBe(0);
    });
  });

  describe('when the alpha of the texture is coverage', () => {
    it('should not let the colour under transparent pixels bleed into the visible ones', async () => {
      const pixels = await pixelsOf(
        await resizeTexture(await redBesideHiddenGreen(), 8, 2, 'coverage'),
      );

      const visible = pixels.filter(([, , , alpha]) => alpha > 8);
      expect(visible.length).toBeGreaterThan(0);
      expect(Math.max(...visible.map(([, green]) => green))).toBeLessThan(8);
    });
  });

  describe('when the texture has no alpha channel', () => {
    it('should resize it the same either way', async () => {
      const input = await sharp(await rgba(32, 32, (x, y) => [x * 8, y * 8, 99, 255]))
        .removeAlpha()
        .png()
        .toBuffer();

      const [data, coverage] = await Promise.all([
        resizeTexture(input, 16, 16, 'data'),
        resizeTexture(input, 16, 16, 'coverage'),
      ]);

      expect(data.equals(coverage)).toBe(true);
    });
  });

  describe('when the texture is in a format the dialog does not read', () => {
    it('should refuse it', async () => {
      const input = await sharp(await rgba(8, 8, () => [10, 20, 30, 255]))
        .webp()
        .toBuffer();

      await expect(resizeTexture(input, 4, 4, 'data')).rejects.toThrow(/webp/);
    });
  });

  describe('when the texture states a size far larger than any texture a scene uses', () => {
    it('should refuse it before decoding it', async () => {
      const input = withStatedSize(await rgba(8, 8, () => [10, 20, 30, 255]), 12_000, 12_000);

      await expect(resizeTexture(input, 1024, 1024, 'data')).rejects.toThrow(/pixel limit/);
    });
  });
});

/** The PNG with the size its header states changed, and the header's checksum to match. */
function withStatedSize(png: Buffer, width: number, height: number): Buffer {
  const patched = Buffer.from(png);
  patched.writeUInt32BE(width, 16);
  patched.writeUInt32BE(height, 20);
  patched.writeUInt32BE(crc32(patched.subarray(12, 29)), 29);
  return patched;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

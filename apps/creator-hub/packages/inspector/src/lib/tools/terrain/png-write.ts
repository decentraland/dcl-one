import type { TerrainField } from './field';

/**
 * Heightmap export: the terrain's heights as a 16-bit greyscale PNG, one pixel per height
 * sample over the scene's bounding box, north up. Black is 0 m and white the highest point;
 * the range is kept in a text chunk, so importing the file gives the same heights back to
 * the centimetre.
 */

/** The text chunk's keyword; its text is `{"low":0,"high":12.5}` in metres. */
export const HEIGHT_RANGE_KEY = 'dcl-terrain-heights';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function chunk(name: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(body, 8);
  dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

const latin1 = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0) & 0xff);

/** A 16-bit greyscale PNG of `values` (0..65535, row-major, top row first). */
export async function encodePngGrey16(
  width: number,
  height: number,
  values: Uint16Array,
  text: Record<string, string> = {},
): Promise<Uint8Array> {
  const raw = new Uint8Array(height * (1 + width * 2));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 2);
    raw[row] = 0; // no filter
    for (let x = 0; x < width; x++) {
      const v = values[y * width + x];
      raw[row + 1 + x * 2] = v >> 8;
      raw[row + 2 + x * 2] = v & 0xff;
    }
  }
  const header = new Uint8Array(13);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  header.set([16, 0, 0, 0, 0], 8); // 16 bits, greyscale, deflate, no filter, no interlace
  return join([
    SIGNATURE,
    chunk('IHDR', header),
    ...Object.entries(text).map(([key, value]) => chunk('tEXt', latin1(`${key}\0${value}`))),
    chunk('IDAT', await deflate(raw)),
    chunk('IEND', new Uint8Array()),
  ]);
}

/** The most bytes one stored deflate block holds. */
const MAX_STORED = 0xffff;

/**
 * A small 8-bit RGBA PNG of `pixels` (row-major, top row first), made at once: its pixels are
 * stored uncompressed, since the browser only compresses asynchronously.
 */
export function encodeSmallPngRgba(width: number, height: number, pixels: Uint8Array): Uint8Array {
  const stride = 1 + width * 4;
  const raw = new Uint8Array(height * stride); // each row's first byte stays 0: no filter
  // untranslated: an error for developers
  if (raw.length > MAX_STORED) throw new Error('Image too large to store uncompressed');
  for (let y = 0; y < height; y++) {
    raw.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }
  let a = 1;
  let b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  // The zlib header, one final stored block (its length and the length's complement), Adler-32.
  const data = new Uint8Array(7 + raw.length + 4);
  const zlib = new DataView(data.buffer);
  data.set([0x78, 0x01, 1]);
  zlib.setUint16(3, raw.length, true);
  zlib.setUint16(5, ~raw.length & 0xffff, true);
  data.set(raw, 7);
  zlib.setUint32(7 + raw.length, ((b << 16) | a) >>> 0);
  const header = new Uint8Array(13);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA, deflate, no filter, no interlace
  return join([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', data),
    chunk('IEND', new Uint8Array()),
  ]);
}

const SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The terrain's heights as a heightmap PNG, and the range it maps black and white to. */
export async function exportHeightmap(
  field: TerrainField,
): Promise<{ bytes: Uint8Array; low: number; high: number }> {
  let high = 0;
  for (const h of field.heights) high = Math.max(high, h);
  // A flat terrain still gets a range, so the file reads back as flat ground at 0.
  high = Math.max(high, 0.01);
  const values = new Uint16Array(field.columns * field.rows);
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      // The image's top row is the scene's north edge, as import reads it.
      const y = field.rows - 1 - row;
      values[y * field.columns + col] = Math.round((field.heightAt(col, row) / high) * 0xffff);
    }
  }
  const range = { low: 0, high: Math.round(high * 1000) / 1000 };
  const bytes = await encodePngGrey16(field.columns, field.rows, values, {
    [HEIGHT_RANGE_KEY]: JSON.stringify(range),
  });
  return { bytes, ...range };
}

/** The heights an exported heightmap maps black and white to, or null for any other image. */
export function heightRangeOf(text: Record<string, string> | undefined) {
  const raw = text?.[HEIGHT_RANGE_KEY];
  if (!raw) return null;
  try {
    const { low, high } = JSON.parse(raw);
    if (typeof low !== 'number' || typeof high !== 'number' || !(high >= low)) return null;
    return { low, high };
  } catch {
    return null;
  }
}

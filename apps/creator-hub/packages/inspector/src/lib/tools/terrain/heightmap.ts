import type { GreyImage } from './generate';

import { t } from '../../i18n';

/** Largest heightmap side read, in pixels: far finer than any scene's grid. */
export const MAX_HEIGHTMAP_SIDE = 4096;

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Channels per pixel for each PNG colour type this reader takes. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

const isPng = (bytes: Uint8Array) => PNG_SIGNATURE.every((b, i) => bytes[i] === b);

/**
 * Inflate at most `limit` bytes: a PNG's pixels need no more, and a crafted file that
 * inflates far past its size (a scene's stamp, read every time the tool opens) stops there.
 */
async function inflate(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const reader = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'))
    .getReader();
  const out = new Uint8Array(limit);
  let at = 0;
  try {
    while (at < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, limit - at);
      out.set(value.subarray(0, take), at);
      at += take;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out.subarray(0, at);
}

/**
 * A PNG's greys, exact to its bit depth: a 16-bit greyscale heightmap keeps all 65,536
 * steps, which a canvas would round to 256. Takes grey, grey + alpha, RGB and RGBA at 8 or
 * 16 bits, not interlaced; colour is averaged to grey.
 */
export async function decodePngGrey(bytes: Uint8Array): Promise<GreyImage> {
  if (!isPng(bytes)) throw new Error(t('Not a PNG file'));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = -1;
  const parts: Uint8Array[] = [];
  const text: Record<string, string> = {};
  while (offset + 8 <= bytes.byteLength) {
    const length = dv.getUint32(offset);
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (name === 'IHDR') {
      width = dv.getUint32(offset + 8);
      height = dv.getUint32(offset + 12);
      depth = body[8];
      type = body[9];
      if (body[12] !== 0)
        throw new Error(t('Interlaced PNGs are not supported; save it without interlacing'));
    } else if (name === 'IDAT') {
      parts.push(body);
    } else if (name === 'tEXt') {
      const split = body.indexOf(0);
      if (split > 0) {
        text[String.fromCharCode(...body.subarray(0, split))] = String.fromCharCode(
          ...body.subarray(split + 1),
        );
      }
    } else if (name === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const channels = CHANNELS[type];
  if (!channels || (depth !== 8 && depth !== 16)) {
    throw new Error(t('Use a greyscale or colour PNG with 8 or 16 bits per channel'));
  }
  if (width < 2 || height < 2 || width > MAX_HEIGHTMAP_SIDE || height > MAX_HEIGHTMAP_SIDE) {
    throw new Error(
      t('A heightmap must be 2 to {MAX_HEIGHTMAP_SIDE} pixels a side', { MAX_HEIGHTMAP_SIDE }),
    );
  }
  const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  const bytesPerPixel = channels * (depth / 8);
  const stride = width * bytesPerPixel;
  const raw = await inflate(joined, height * (stride + 1));
  if (raw.length < height * (stride + 1)) throw new Error(t('The PNG is truncated'));

  const data = new Float32Array(width * height);
  const previous = new Uint8Array(stride);
  const line = new Uint8Array(stride);
  const max = depth === 16 ? 65535 : 255;
  const colour = channels >= 3 ? 3 : 1;
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start];
    for (let i = 0; i < stride; i++) {
      const x = raw[start + 1 + i];
      const a = i >= bytesPerPixel ? line[i - bytesPerPixel] : 0;
      const b = previous[i];
      const c = i >= bytesPerPixel ? previous[i - bytesPerPixel] : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = x;
          break;
        case 1:
          value = x + a;
          break;
        case 2:
          value = x + b;
          break;
        case 3:
          value = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new Error(t('The PNG is damaged'));
      }
      line[i] = value & 0xff;
    }
    for (let px = 0; px < width; px++) {
      let sum = 0;
      for (let ch = 0; ch < colour; ch++) {
        const o = px * bytesPerPixel + ch * (depth / 8);
        sum += depth === 16 ? (line[o] << 8) | line[o + 1] : line[o];
      }
      data[y * width + px] = sum / colour / max;
    }
    previous.set(line);
  }
  return Object.keys(text).length ? { width, height, data, text } : { width, height, data };
}

/** Any image the browser reads (JPEG, WebP, PNG), at 8 bits, through a canvas. */
async function decodeWithCanvas(bytes: Uint8Array, type: string): Promise<GreyImage> {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type }));
  const width = Math.min(bitmap.width, MAX_HEIGHTMAP_SIDE);
  const height = Math.min(bitmap.height, MAX_HEIGHTMAP_SIDE);
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error(t('The image could not be read'));
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const pixels = context.getImageData(0, 0, width, height).data;
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) {
    data[i] = (pixels[i * 4] + pixels[i * 4 + 1] + pixels[i * 4 + 2]) / 3 / 255;
  }
  return { width, height, data };
}

/** A heightmap file's greys: a PNG read exactly, anything else through the browser. */
export async function readHeightmap(bytes: Uint8Array, fileName: string): Promise<GreyImage> {
  if (isPng(bytes)) return decodePngGrey(bytes);
  const type = /\.jpe?g$/i.test(fileName) ? 'image/jpeg' : 'image/webp';
  return decodeWithCanvas(bytes, type);
}

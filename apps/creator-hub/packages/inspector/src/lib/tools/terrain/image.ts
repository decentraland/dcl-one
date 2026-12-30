import { t } from '../../i18n';

/**
 * Reading a layer texture's format and size from its bytes, and checking it against
 * Decentraland's texture rules (creator docs, "Texture size constraints"): PNG or JPEG,
 * each side a power of two of at most 1024 pixels.
 */

export type ImageInfo = { format: 'png' | 'jpg'; width: number; height: number };

/** The largest side a scene texture may have. */
export const MAX_TEXTURE_SIDE = 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Format and size of a PNG or JPEG, or null for anything else or a truncated file. */
export function readImageInfo(bytes: Uint8Array): ImageInfo | null {
  if (bytes.length >= 24 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The first chunk is IHDR: width and height, big-endian.
    if (String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
    return { format: 'png', width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return readJpegSize(bytes);
  }
  return null;
}

function readJpegSize(bytes: Uint8Array): ImageInfo | null {
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    // Fill bytes, and markers with no length.
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return null;
    // Start of frame (SOF0–SOF15, except DHT, JPG and DAC): precision, height, width.
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      if (i + 9 > bytes.length) return null;
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      return { format: 'jpg', width, height };
    }
    if (marker === 0xda || marker === 0xd9) return null; // image data before any frame
    i += 2 + length;
  }
  return null;
}

const isPowerOfTwo = (n: number) => n > 0 && (n & (n - 1)) === 0;

/** The power of two nearest a side (in steps of doubling), at most {@link MAX_TEXTURE_SIDE}. */
export const nearestTextureSide = (n: number) =>
  Math.min(MAX_TEXTURE_SIDE, Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, n)))));

/**
 * Whether every viewer reads the file as it is: an 8-bit RGB or RGBA PNG, or a baseline
 * colour or grey JPEG. Others (16-bit or palette PNGs, progressive or CMYK JPEGs) are
 * re-encoded, since an engine that can't read one shows the layer untextured.
 */
export function isPlainTexture(bytes: Uint8Array): boolean {
  const info = readImageInfo(bytes);
  if (!info) return false;
  if (info.format === 'png') {
    const depth = bytes[24];
    const colour = bytes[25];
    return depth === 8 && (colour === 2 || colour === 6);
  }
  let i = 2;
  while (i + 9 <= bytes.length) {
    if (bytes[i] !== 0xff) return false;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xc0 || marker === 0xc1) {
      const components = bytes[i + 9];
      return components === 1 || components === 3;
    }
    if (marker >= 0xc2 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return false;
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return false;
}

/** The size a texture is drawn at to meet the rules: each side the nearest power of two. */
export function textureSizeFor(width: number, height: number) {
  return { width: nearestTextureSide(width), height: nearestTextureSide(height) };
}

/** Whether a PNG may hold transparent pixels (grey+alpha, RGBA, or a palette with tRNS). */
function mayHaveAlpha(bytes: Uint8Array): boolean {
  const info = readImageInfo(bytes);
  if (info?.format !== 'png') return false;
  const colour = bytes[25];
  if (colour === 4 || colour === 6) return true;
  for (let i = 8; i + 8 <= bytes.length; ) {
    const length =
      ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    const type = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
    if (type === 'tRNS') return true;
    if (type === 'IDAT') return false;
    i += 12 + length;
  }
  return false;
}

/**
 * An image as a terrain texture: kept as it is when it already meets the rules, otherwise
 * redrawn at the nearest power-of-two size (at most 1024 a side) as a plain PNG (if it can
 * be see-through) or JPEG. `note` says what changed, for the panel; null when nothing did.
 */
export async function fitTexture(
  name: string,
  bytes: Uint8Array,
): Promise<{ bytes: Uint8Array; note: string | null }> {
  const info = readImageInfo(bytes);
  if (info && isPlainTexture(bytes) && textureProblem(name, bytes) === null) {
    return { bytes, note: null };
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart]));
  } catch {
    throw new Error(
      t('{name} could not be read as an image. Use a PNG, JPEG or WebP file.', { name }),
    );
  }
  const size = textureSizeFor(bitmap.width, bitmap.height);
  const canvas = new OffscreenCanvas(size.width, size.height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error(t('{name} could not be converted.', { name }));
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  const from = `${bitmap.width} × ${bitmap.height}`;
  bitmap.close();
  const png = mayHaveAlpha(bytes);
  const blob = await canvas.convertToBlob(
    png ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.9 },
  );
  const out = new Uint8Array(await blob.arrayBuffer());
  const to = `${size.width} × ${size.height}`;
  const note =
    from === to
      ? t('{name} was converted to {format} so every viewer can show it.', {
          name,
          format: png ? 'PNG' : 'JPEG',
        })
      : t(
          '{name} was resized from {from} to {to} pixels: textures need each side a power of two, at most {MAX_TEXTURE_SIDE}.',
          { name, from, to, MAX_TEXTURE_SIDE },
        );
  return { bytes: out, note };
}

/**
 * Why an image can't be a terrain texture, in words for the creator, or null when it can.
 * `name` is how the creator knows the file.
 */
export function textureProblem(name: string, bytes: Uint8Array): string | null {
  const info = readImageInfo(bytes);
  if (!info) return t('{name} is not a PNG or JPEG image.', { name });
  const { width, height } = info;
  if (width > MAX_TEXTURE_SIDE || height > MAX_TEXTURE_SIDE) {
    return t(
      '{name} is {width} × {height} pixels; textures can be at most {MAX_TEXTURE_SIDE} pixels on a side.',
      { name, width, height, MAX_TEXTURE_SIDE },
    );
  }
  if (!isPowerOfTwo(width) || !isPowerOfTwo(height)) {
    return t(
      '{name} is {width} × {height} pixels; each side must be a power of two, such as 256, 512 or 1024.',
      { name, width, height },
    );
  }
  return null;
}

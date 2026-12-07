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

/**
 * Why an image can't be a terrain texture, in words for the creator, or null when it can.
 * `name` is how the creator knows the file.
 */
export function textureProblem(name: string, bytes: Uint8Array): string | null {
  const info = readImageInfo(bytes);
  if (!info) return `${name} is not a PNG or JPEG image.`;
  const { width, height } = info;
  if (width > MAX_TEXTURE_SIDE || height > MAX_TEXTURE_SIDE) {
    return `${name} is ${width} × ${height} pixels; textures can be at most ${MAX_TEXTURE_SIDE} pixels on a side.`;
  }
  if (!isPowerOfTwo(width) || !isPowerOfTwo(height)) {
    return `${name} is ${width} × ${height} pixels; each side must be a power of two, such as 256, 512 or 1024.`;
  }
  return null;
}

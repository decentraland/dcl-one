import type { BaseAsset, ModelAsset, TextureIssue } from './types';

/**
 * The texture size constraints of a scene: each side of a texture is a power of two, 1024 px at
 * most. The import dialog names the textures of a model that break them (`findTextureIssues`), and
 * the import resizes them once the user confirms it (`resizeModelTextures`).
 *
 * Covered: PNG and JPEG textures stored inside a `.glb`, and the image files a model names beside
 * it. Left as they are: textures in another format, a `.gltf`'s textures written as data URIs or
 * kept in its `.bin`, and a texture whose bytes the file shares with other data.
 */
export const MAX_TEXTURE_SIZE = 1024;

type ImageFormat = 'image/png' | 'image/jpeg';
type ImageSize = { width: number; height: number; mimeType: ImageFormat };

/** Draws an image again at another size, in the format it has. */
export type ResizeImage = (
  bytes: Uint8Array,
  mimeType: ImageFormat,
  width: number,
  height: number,
) => Promise<Uint8Array>;

/** The side a texture's side becomes: the nearest power of two, `MAX_TEXTURE_SIZE` at most. */
export function fitTextureSide(side: number): number {
  if (side <= 1) return 1;
  const below = 2 ** Math.floor(Math.log2(side));
  // Nearest by ratio: 700 is closer to 512 than to 1024, 750 the other way.
  const nearest = side * side < below * below * 2 ? below : below * 2;
  return Math.min(nearest, MAX_TEXTURE_SIZE);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The size a PNG or JPEG states in its header; `undefined` for anything else. */
export function readImageSize(bytes: Uint8Array): ImageSize | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return { width: view.getUint32(16), height: view.getUint32(20), mimeType: 'image/png' };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  // JPEG: walk the segments to the frame header, which holds the size.
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset++;
      continue;
    }
    const isFrameHeader =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      return {
        width: view.getUint16(offset + 7),
        height: view.getUint16(offset + 5),
        mimeType: 'image/jpeg',
      };
    }
    offset += 2 + view.getUint16(offset + 2);
  }
  return undefined;
}

function issueOf(name: string, bytes: Uint8Array): (TextureIssue & ImageSize) | undefined {
  const size = readImageSize(bytes);
  if (!size || !size.width || !size.height) return undefined;
  const fitWidth = fitTextureSide(size.width);
  const fitHeight = fitTextureSide(size.height);
  if (fitWidth === size.width && fitHeight === size.height) return undefined;
  return { name, ...size, fitWidth, fitHeight };
}

// GLB container

const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;

type GltfJson = {
  buffers?: { uri?: string; byteLength: number }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[];
  images?: { name?: string; uri?: string; bufferView?: number; mimeType?: string }[];
};

type Glb = { json: GltfJson; bin: Uint8Array };

function parseGlb(bytes: Uint8Array): Glb | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || view.getUint32(0, true) !== GLB_MAGIC) return undefined;
  let json: GltfJson | undefined;
  let bin: Uint8Array | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === JSON_CHUNK && !json) json = JSON.parse(new TextDecoder().decode(data));
    if (type === BIN_CHUNK && !bin) bin = data;
    offset += 8 + length;
  }
  return json && bin ? { json, bin } : undefined;
}

const padTo4 = (length: number) => (4 - (length % 4)) % 4;

function writeGlb({ json, bin }: Glb): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = text.length + padTo4(text.length);
  const binLength = bin.length + padTo4(bin.length);
  const bytes = new Uint8Array(12 + 8 + jsonLength + 8 + binLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, JSON_CHUNK, true);
  // The JSON chunk is padded with spaces, the binary one with zeros.
  bytes.fill(0x20, 20, 20 + jsonLength);
  bytes.set(text, 20);
  view.setUint32(20 + jsonLength, binLength, true);
  view.setUint32(24 + jsonLength, BIN_CHUNK, true);
  bytes.set(bin, 28 + jsonLength);
  return bytes;
}

type EmbeddedTexture = { name: string; view: number; start: number; end: number };

/** The textures a `.glb` stores in buffer views that nothing else in the file overlaps. */
function embeddedTextures({ json, bin }: Glb): EmbeddedTexture[] {
  const views = json.bufferViews ?? [];
  // Only the file's own binary chunk: a buffer with a `uri` lives outside it.
  const inBin = (index: number) => views[index]?.buffer === 0 && !json.buffers?.[0]?.uri;
  const range = (index: number) => {
    const start = views[index].byteOffset ?? 0;
    return { start, end: start + views[index].byteLength };
  };
  const found = new Map<number, EmbeddedTexture>();
  (json.images ?? []).forEach((image, index) => {
    const view = image.bufferView;
    if (view === undefined || found.has(view) || !inBin(view)) return;
    const { start, end } = range(view);
    if (end > bin.length) return;
    const overlapped = views.some((_, other) => {
      if (other === view || !inBin(other)) return false;
      const taken = range(other);
      return taken.start < end && start < taken.end;
    });
    if (!overlapped) found.set(view, { name: image.name || `image ${index}`, view, start, end });
  });
  return [...found.values()].sort((a, b) => a.start - b.start);
}

async function bytesOf(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

const isGlb = (asset: Pick<BaseAsset, 'extension'>) => asset.extension === 'glb';

/** The textures of a model that the import would resize, with the size each one gets. */
export async function findTextureIssues(
  model: Pick<ModelAsset, 'blob' | 'extension' | 'images'>,
): Promise<TextureIssue[]> {
  const issues: (TextureIssue | undefined)[] = [];
  if (isGlb(model)) {
    const glb = parseGlb(await bytesOf(model.blob));
    for (const texture of glb ? embeddedTextures(glb) : []) {
      issues.push(issueOf(texture.name, glb!.bin.subarray(texture.start, texture.end)));
    }
  }
  for (const image of model.images) {
    issues.push(issueOf(image.blob.name, await bytesOf(image.blob)));
  }
  return issues
    .filter($ => !!$)
    .map(({ name, width, height, fitWidth, fitHeight }) => ({
      name,
      width,
      height,
      fitWidth,
      fitHeight,
    }));
}

async function resizeGlb(file: File, resize: ResizeImage): Promise<File> {
  const glb = parseGlb(await bytesOf(file));
  if (!glb) return file;
  const views = glb.json.bufferViews ?? [];
  const parts: Uint8Array[] = [];
  let copied = 0;
  let shift = 0;
  // How far the bytes from each resized texture's end onwards have moved, in file order.
  const shifts: { from: number; by: number }[] = [];
  const resized = new Set<number>();

  for (const texture of embeddedTextures(glb)) {
    const old = glb.bin.subarray(texture.start, texture.end);
    const issue = issueOf(texture.name, old);
    if (!issue) continue;
    const drawn = await resize(old, issue.mimeType, issue.fitWidth, issue.fitHeight);
    // Padded so what follows moves by a multiple of 4 and keeps the alignment it had.
    const padding = (((old.length - drawn.length) % 4) + 4) % 4;
    parts.push(glb.bin.subarray(copied, texture.start), drawn, new Uint8Array(padding));
    copied = texture.end;
    views[texture.view].byteOffset = texture.start + shift;
    views[texture.view].byteLength = drawn.length;
    shift += drawn.length + padding - old.length;
    shifts.push({ from: texture.end, by: shift });
    resized.add(texture.view);
  }
  if (!shifts.length) return file;
  parts.push(glb.bin.subarray(copied));

  views.forEach((view, index) => {
    if (view.buffer !== 0 || resized.has(index)) return;
    const offset = view.byteOffset ?? 0;
    const by = shifts.findLast($ => $.from <= offset)?.by ?? 0;
    if (by) view.byteOffset = offset + by;
  });

  const bin = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let written = 0;
  for (const part of parts) {
    bin.set(part, written);
    written += part.length;
  }
  glb.json.buffers![0].byteLength = bin.length;
  return new File([writeGlb({ json: glb.json, bin }) as BlobPart], file.name, { type: file.type });
}

async function resizeImageFile(file: File, resize: ResizeImage): Promise<File> {
  const bytes = await bytesOf(file);
  const issue = issueOf(file.name, bytes);
  if (!issue) return file;
  const drawn = await resize(bytes, issue.mimeType, issue.fitWidth, issue.fitHeight);
  return new File([drawn as BlobPart], file.name, { type: file.type });
}

/**
 * The model with every texture `findTextureIssues` names drawn again at its fitting size: inside
 * the `.glb`, and in the image files beside the model. Each keeps its format and its name.
 */
export async function resizeModelTextures<T extends ModelAsset>(
  model: T,
  resize: ResizeImage = resizeInBrowser,
): Promise<T> {
  const blob = isGlb(model) ? await resizeGlb(model.blob, resize) : model.blob;
  const images: BaseAsset[] = [];
  for (const image of model.images) {
    images.push({ ...image, blob: await resizeImageFile(image.blob, resize) });
  }
  return { ...model, blob, images, textureIssues: [] };
}

const JPEG_QUALITY = 0.92;

/** Resizes with the browser's own decoder and encoder, so the import needs no other tool. */
const resizeInBrowser: ResizeImage = async (bytes, mimeType, width, height) => {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mimeType }), {
    resizeWidth: width,
    resizeHeight: height,
    resizeQuality: 'high',
    // The pixels are data as much as colour (normal and roughness maps): no colour management.
    colorSpaceConversion: 'none',
  });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No 2D canvas to resize the texture on');
    context.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, mimeType, JPEG_QUALITY),
    );
    if (!blob) throw new Error('The resized texture could not be encoded');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
};

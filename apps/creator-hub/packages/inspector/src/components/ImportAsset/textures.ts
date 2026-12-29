import { getConfig } from '../../lib/logic/config';
import { createIframeScene, getSceneClient } from '../../lib/rpc/scene';
import type { TextureAlpha, TextureResizeRequest, TextureTools } from '../../lib/rpc/scene/client';
import type { BaseAsset, ModelAsset, TextureIssue } from './types';

/**
 * The texture size constraints of a scene: each side of a texture is a power of two, 1024 px at
 * most. The import dialog names the textures of a model that break them (`findTextureIssues`), and
 * the import resizes them once the user confirms it (`resizeModelTextures`).
 *
 * The pixels are resized by the host, with the toolchain of its Optimize tool (`resizeOnHost`):
 * the browser's canvas stores colour multiplied by alpha, which loses the colour of pixels whose
 * alpha is low. This file finds the textures, says what each one's alpha means and puts the
 * resized bytes back where the originals were, leaving the rest of the model byte for byte.
 *
 * Covered: PNG and JPEG textures stored inside a `.glb`, and the image files a model names beside
 * it. Left as they are: textures in another format, a `.gltf`'s textures written as data URIs or
 * kept in its `.bin`, and a texture whose bytes the file shares with other data.
 */
export const MAX_TEXTURE_SIZE = 1024;

/**
 * How long the import waits for the host to resize one model's textures before it imports the
 * model as it was dropped. The host ends its own resize sooner (`RESIZE_TIMEOUT_MS` in the Creator
 * Hub's optimizer), so this only runs out when its answer is lost.
 */
export const RESIZE_TIMEOUT_MS = 4 * 60_000;
/** The time the host gives the download of its tools (`INSTALL_TIMEOUT_MS` in its optimizer). */
export const TOOLS_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

type ImageFormat = 'image/png' | 'image/jpeg';
type ImageSize = { width: number; height: number; mimeType: ImageFormat };

/** Resizes each texture to the size asked for, in the format it has, in the order given. */
export type ResizeTextures = (textures: TextureResizeRequest[]) => Promise<Uint8Array[]>;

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

type TextureRef = { index?: number };

type GltfJson = {
  buffers?: { uri?: string; byteLength: number }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[];
  images?: { name?: string; uri?: string; bufferView?: number; mimeType?: string }[];
  textures?: { source?: number; extensions?: Record<string, { source?: number } | undefined> }[];
  materials?: {
    alphaMode?: string;
    pbrMetallicRoughness?: { baseColorTexture?: TextureRef };
    extensions?: { KHR_materials_pbrSpecularGlossiness?: { diffuseTexture?: TextureRef } };
  }[];
};

/**
 * What the alpha channel of an image is to the model. It is how much of each pixel shows only
 * where a blended or masked material uses the image as its base colour; anywhere else (an opaque
 * material, a normal or roughness map) the renderer ignores alpha or reads it as data, so its
 * value must not change the colour beside it.
 */
function alphaOf(json: GltfJson, image: number): TextureAlpha {
  const textures = new Set<number>();
  (json.textures ?? []).forEach((texture, index) => {
    const sources = [
      texture.source,
      ...Object.values(texture.extensions ?? {}).map($ => $?.source),
    ];
    if (sources.includes(image)) textures.add(index);
  });
  const covers = (json.materials ?? []).some(material => {
    if (material.alphaMode !== 'BLEND' && material.alphaMode !== 'MASK') return false;
    const colour =
      material.pbrMetallicRoughness?.baseColorTexture ??
      material.extensions?.KHR_materials_pbrSpecularGlossiness?.diffuseTexture;
    return colour?.index !== undefined && textures.has(colour.index);
  });
  return covers ? 'coverage' : 'data';
}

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

type EmbeddedTexture = { name: string; image: number; view: number; start: number; end: number };

/** The textures a `.glb` stores in buffer views that nothing else in the file overlaps. */
function embeddedTextures({ json, bin }: Glb): EmbeddedTexture[] {
  const views = json.bufferViews ?? [];
  // Only the file's own binary chunk: a buffer with a `uri` lives outside it.
  // The binary chunk is buffer 0 only when the file declares that buffer without a URI.
  const bin0 = json.buffers?.[0];
  const inBin = (index: number) => views[index]?.buffer === 0 && !!bin0 && !bin0.uri;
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
    if (overlapped) return;
    found.set(view, { name: image.name || `image ${index}`, image: index, view, start, end });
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

/** A texture to resize, and where its resized bytes go. */
type Job = { request: TextureResizeRequest; store: (resized: Uint8Array) => void };

const jobOf = (
  name: string,
  data: Uint8Array,
  alpha: TextureAlpha,
  store: Job['store'],
): Job | undefined => {
  const issue = issueOf(name, data);
  if (!issue) return undefined;
  return { request: { data, width: issue.fitWidth, height: issue.fitHeight, alpha }, store };
};

/** The `.glb` with each of its textures replaced by the bytes given for it, if any. */
function replaceEmbedded(glb: Glb, replaced: Map<EmbeddedTexture, Uint8Array>): Uint8Array {
  const views = glb.json.bufferViews ?? [];
  const parts: Uint8Array[] = [];
  let copied = 0;
  let shift = 0;
  // How far the bytes from each resized texture's end onwards have moved, in file order.
  const shifts: { from: number; by: number }[] = [];
  const resized = new Set<number>();

  for (const texture of embeddedTextures(glb)) {
    const drawn = [...replaced].find(([$]) => $.view === texture.view)?.[1];
    if (!drawn) continue;
    const length = texture.end - texture.start;
    // Padded so what follows moves by a multiple of 4 and keeps the alignment it had.
    const padding = (((length - drawn.length) % 4) + 4) % 4;
    parts.push(glb.bin.subarray(copied, texture.start), drawn, new Uint8Array(padding));
    copied = texture.end;
    views[texture.view].byteOffset = texture.start + shift;
    views[texture.view].byteLength = drawn.length;
    shift += drawn.length + padding - length;
    shifts.push({ from: texture.end, by: shift });
    resized.add(texture.view);
  }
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
  return writeGlb({ json: glb.json, bin });
}

// As the import matches a model's image URIs to the files dropped with it: `normalizeFileName`
// of `utils.ts`, written again here because `utils.ts` imports this file.
const fileNameOf = (uri: string) => uri.trim().replace(/\s+/g, '_');

function parseJson(bytes: Uint8Array): GltfJson {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

/**
 * The model with every texture `findTextureIssues` names resized to its fitting size: inside the
 * `.glb`, and in the image files beside the model. Each keeps its format and its name. All of a
 * model's textures go to `resize` in one call.
 */
export async function resizeModelTextures<T extends ModelAsset>(
  model: T,
  resize: ResizeTextures = resizeOnHost,
): Promise<T> {
  const modelBytes = await bytesOf(model.blob);
  const glb = isGlb(model) ? parseGlb(modelBytes) : undefined;
  const json = glb?.json ?? (isGlb(model) ? {} : parseJson(modelBytes));
  const jobs: (Job | undefined)[] = [];

  const embedded = new Map<EmbeddedTexture, Uint8Array>();
  for (const texture of glb ? embeddedTextures(glb) : []) {
    const data = glb!.bin.subarray(texture.start, texture.end);
    jobs.push(
      jobOf(texture.name, data, alphaOf(json, texture.image), $ => embedded.set(texture, $)),
    );
  }

  const images = [...model.images];
  for (const [index, image] of model.images.entries()) {
    const { name, type } = image.blob;
    const declared = (json.images ?? []).findIndex(
      $ => $.uri && fileNameOf($.uri) === fileNameOf(name),
    );
    jobs.push(
      jobOf(name, await bytesOf(image.blob), alphaOf(json, declared), resized => {
        images[index] = { ...image, blob: new File([resized as BlobPart], name, { type }) };
      }),
    );
  }

  const wanted = jobs.filter($ => !!$);
  if (!wanted.length) return { ...model, textureIssues: [] };
  const resized = await resize(wanted.map($ => $.request));
  if (resized.length !== wanted.length) throw new Error('The host did not resize every texture');
  wanted.forEach((job, index) => job.store(resized[index]));

  const blob = embedded.size
    ? new File([replaceEmbedded(glb!, embedded) as BlobPart], model.blob.name, {
        type: model.blob.type,
      })
    : model.blob;
  return { ...model, blob, images, textureIssues: [] };
}

/**
 * The client of the host the inspector runs in (the Creator Hub), if any. Under some renderers
 * the inspector only sets it up once the renderer is built, which an import can come before, so
 * it is set up here when it is not there yet.
 */
function hostClient() {
  const { dataLayerRpcParentUrl } = getConfig();
  if (dataLayerRpcParentUrl) createIframeScene(dataLayerRpcParentUrl);
  return getSceneClient();
}

/** The host's resize: the Creator Hub, with the toolchain of its Optimize tool. */
const resizeOnHost: ResizeTextures = async textures => {
  const client = hostClient();
  if (!client) throw new Error('No host to resize the textures');
  return (await client.resizeTextures(textures)).textures;
};

// A request sent while the host is still setting its side up (a scene that has just opened) is
// lost, and a host with no such method never answers, so the question is asked again until an
// answer comes or the time is up.
const TOOLS_ASK_EVERY_MS = 1_000;
const TOOLS_ASK_TIMES = 5;

/**
 * Whether the host can resize textures, and whether it has to download its toolchain first.
 * `undefined` without such a host (the standalone inspector, or one that does not answer): the
 * import then neither announces a resize nor attempts one.
 */
export async function getTextureTools(): Promise<TextureTools | undefined> {
  const client = hostClient();
  if (!client) return undefined;
  return new Promise(resolve => {
    let asked = 0;
    const done = (tools: TextureTools | undefined) => {
      clearInterval(timer);
      resolve(tools);
    };
    const ask = () => {
      if (asked++ === TOOLS_ASK_TIMES) return done(undefined);
      client.getTextureTools().then(done, () => done(undefined));
    };
    const timer = setInterval(ask, TOOLS_ASK_EVERY_MS);
    ask();
  });
}

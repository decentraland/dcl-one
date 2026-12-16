const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_HEADER_BYTES = 12;
export const GLB_CHUNK_HEADER_BYTES = 8;

/** Reads up to `length` bytes of one file from `offset` (fewer when the file ends first). */
export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

/**
 * Bytes asked for first. A GLB's header and JSON fit in far less for nearly every model, so one
 * read is usually enough.
 */
export const GLB_HEAD_BYTES = 64 * 1024;

/** Most bytes read of one model for its JSON. */
export const MAX_GLB_READ_BYTES = 1024 * 1024;

type GltfJson = Record<string, unknown>;

function readGlbJsonChunk(bytes: Uint8Array): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES) return null;
  if (view.getUint32(0, true) !== GLB_MAGIC) return null;
  const chunkLength = view.getUint32(GLB_HEADER_BYTES, true);
  const chunkType = view.getUint32(GLB_HEADER_BYTES + 4, true);
  if (chunkType !== GLB_CHUNK_JSON) return null;
  const start = GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES;
  const end = Math.min(start + chunkLength, bytes.byteLength);
  return new TextDecoder().decode(bytes.subarray(start, end));
}

/**
 * How many bytes from the start of a GLB its header and JSON chunk span, read from its first
 * 20 bytes; null when `head` does not start like a GLB whose first chunk is JSON.
 */
export function getGlbJsonChunkEnd(head: Uint8Array): number | null {
  if (head.byteLength < GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) return null;
  if (view.getUint32(GLB_HEADER_BYTES + 4, true) !== GLB_CHUNK_JSON) return null;
  return GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES + view.getUint32(GLB_HEADER_BYTES, true);
}

/**
 * The part of a model file that holds its JSON: a GLB's header and JSON chunk, or the whole of a
 * text glTF. A GLB's binary chunk (meshes, textures) is never read. Undefined when that part is
 * longer than `MAX_GLB_READ_BYTES`.
 */
export async function readGltfJson(read: ReadRange): Promise<Uint8Array | undefined> {
  const head = await read(0, GLB_HEAD_BYTES);
  const glbEnd = getGlbJsonChunkEnd(head);
  if (glbEnd === null && head.byteLength < GLB_HEAD_BYTES) return head;
  if (glbEnd !== null && glbEnd > MAX_GLB_READ_BYTES) return undefined;
  // The length of a text glTF is unknown: one byte past the limit tells that it is too long.
  const end = glbEnd ?? MAX_GLB_READ_BYTES + 1;
  let bytes = head.subarray(0, end);
  if (bytes.byteLength < end) {
    const rest = await read(head.byteLength, end - head.byteLength);
    bytes = new Uint8Array(head.byteLength + rest.byteLength);
    bytes.set(head);
    bytes.set(rest, head.byteLength);
  }
  return bytes.byteLength > MAX_GLB_READ_BYTES ? undefined : bytes;
}

/** The JSON document of a GLB or glTF file; null when it is malformed. */
export function parseGltfJson(bytes: Uint8Array): GltfJson | null {
  const text = readGlbJsonChunk(bytes) ?? new TextDecoder().decode(bytes);
  try {
    const json: unknown = JSON.parse(text);
    return json && typeof json === 'object' && !Array.isArray(json) ? (json as GltfJson) : null;
  } catch {
    return null;
  }
}

/**
 * Whether a glTF node or mesh name marks collision geometry: the scene renderer hides every mesh
 * whose name contains `collider`, in any case, and uses it for the invisible layer.
 */
export const isColliderName = (name: string) => name.toLowerCase().includes('collider');

function decodeUri(uri: string) {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

function getUris(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => (item as { uri?: unknown } | null)?.uri)
    .filter((uri): uri is string => typeof uri === 'string' && !/^(data|https?):/i.test(uri));
}

/** The files a GLB or glTF file loads by relative URI (buffers and images), decoded. */
export function getGltfResourceUris(bytes: Uint8Array): string[] {
  const gltf = parseGltfJson(bytes);
  if (!gltf) return [];
  return [...getUris(gltf.buffers), ...getUris(gltf.images)].filter(Boolean).map(decodeUri);
}

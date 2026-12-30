import { allOf, t } from '../../lib/i18n';
const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const GLB_HEADER = 12;
const CHUNK_HEADER = 8;

/**
 * The glTF extensions that compress a model in a way no Decentraland explorer decodes, by the
 * name the error gives them. An explorer refuses a file that requires one of them, so the import
 * does too. Draco and mesh quantization are not here: the explorers load them.
 */
const UNSUPPORTED_COMPRESSION: Record<string, string> = {
  EXT_meshopt_compression: 'Meshopt',
  KHR_meshopt_compression: 'Meshopt',
};

export type ModelHeader = {
  extensionsRequired?: string[];
  buffers?: { uri?: string }[];
  images?: { uri?: string }[];
};

/**
 * The JSON of a model, read without the rest of the file: the first chunk of a `.glb`, or the
 * whole `.gltf`. Undefined for a file that is neither.
 */
export async function readModelHeader(file: Blob): Promise<ModelHeader | undefined> {
  try {
    const start = new DataView(await file.slice(0, GLB_HEADER + CHUNK_HEADER).arrayBuffer());
    const isGlb = start.byteLength >= GLB_HEADER && start.getUint32(0, true) === GLB_MAGIC;
    if (!isGlb) return asHeader(JSON.parse(await file.text()));
    if (start.byteLength < GLB_HEADER + CHUNK_HEADER) return undefined;
    if (start.getUint32(GLB_HEADER + 4, true) !== JSON_CHUNK) return undefined;
    const from = GLB_HEADER + CHUNK_HEADER;
    const json = await file.slice(from, from + start.getUint32(GLB_HEADER, true)).text();
    return asHeader(JSON.parse(json));
  } catch {
    return undefined;
  }
}

function asHeader(json: unknown): ModelHeader | undefined {
  return json && typeof json === 'object' && !Array.isArray(json) ? json : undefined;
}

/** The error for a model that requires a compression the explorers cannot decode, if it does. */
export function unsupportedCompressionMessage(header: ModelHeader | undefined): string | undefined {
  const required = Array.isArray(header?.extensionsRequired) ? header.extensionsRequired : [];
  const names = new Set(required.map($ => UNSUPPORTED_COMPRESSION[$]).filter($ => !!$));
  if (names.size === 0) return undefined;
  return t('{names} compression is not supported. Export the model without it.', {
    names: allOf.format(names as Set<string>),
  });
}

/** The files a model names beside it: its buffers and its images, by URI. */
export function externalUris(header: ModelHeader, kind: 'buffers' | 'images'): string[] {
  const list = Array.isArray(header[kind]) ? header[kind] : [];
  return list
    .map($ => $?.uri)
    .filter((uri): uri is string => typeof uri === 'string' && !uri.startsWith('data:'));
}

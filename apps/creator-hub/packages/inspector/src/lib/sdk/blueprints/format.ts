import { Name } from '@dcl/ecs';

import { withAssetDir } from '../../data-layer/host/fs-utils';

/** Every blueprint has a folder of its own here, with this file in it. */
export const BLUEPRINTS_DIR = withAssetDir('blueprints');
/** Never a name that ends in `.composite`: a scene build loads all of those. */
const FILE_NAME = 'blueprint.json';
const FORMAT = 1;
/** Entities below this one are the scene's root, the player and others that scenes share. */
export const FIRST_PART = 512;

/** A blueprint as it is on disk. The entities of `composite` are its parts. */
export type BlueprintFile = {
  format: number;
  id: string;
  name: string;
  /** The number the next new part gets. A deleted part's number is not used again. */
  nextPart: number;
  composite: CompositeJson;
};

export type CompositeJson = {
  version: number;
  components: { name: string; jsonSchema?: unknown; data: Record<string, unknown> }[];
};

export class BlueprintFormatError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseBlueprintFile(text: string): BlueprintFile {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw new BlueprintFormatError('The file is not valid JSON');
  }
  if (!isObject(file) || typeof file.format !== 'number') {
    throw new BlueprintFormatError('The file is not a blueprint');
  }
  if (file.format > FORMAT) {
    throw new BlueprintFormatError('The blueprint was made with a newer Creator Hub');
  }
  const { format, id, name, nextPart, composite } = file;
  const isValid =
    typeof id === 'string' &&
    id !== '' &&
    typeof name === 'string' &&
    typeof nextPart === 'number' &&
    isObject(composite) &&
    Array.isArray(composite.components) &&
    composite.components.every(
      component =>
        isObject(component) && typeof component.name === 'string' && isObject(component.data),
    );
  if (!isValid) throw new BlueprintFormatError('The blueprint is missing some of its contents');
  return { format, id, name, nextPart, composite: composite as CompositeJson };
}

export function writeBlueprintFile(file: Omit<BlueprintFile, 'format'>): string {
  const { id, name, nextPart, composite } = file;
  return `${JSON.stringify({ format: FORMAT, id, name, nextPart, composite }, null, 2)}\n`;
}

/** The same text for the same contents, whatever the order of the keys and of the components. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  const entries = Object.keys(value)
    .filter(key => value[key] !== undefined)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${entries.join()}}`;
}

/** A 53-bit hash (cyrb53): two versions of one blueprint must differ, nothing depends on more. */
function hash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, '0');
}

/**
 * Tells one version of a blueprint's contents from another. Its name, which its top has too, is not
 * part of them: copies have names of their own.
 */
export function getRevision({ components }: CompositeJson): string {
  const contents = Object.fromEntries(
    components.map(({ name, data }) => {
      if (name !== Name.componentName) return [name, data];
      const { [FIRST_PART]: _own, ...names } = data;
      return [name, names];
    }),
  );
  return hash(canonical(contents));
}

export const isBlueprintPath = (path: string) =>
  path.startsWith(`${BLUEPRINTS_DIR}/`) && path.endsWith(`/${FILE_NAME}`);

/** A path for a new blueprint, in a folder that none of `taken` is in. */
export function getNewBlueprintPath(name: string, taken: readonly string[]): string {
  const slug =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'blueprint';
  const used = new Set(taken.map(path => path.toLowerCase()));
  for (let count = 1; ; count++) {
    const path = `${BLUEPRINTS_DIR}/${count === 1 ? slug : `${slug}-${count}`}/${FILE_NAME}`;
    if (!used.has(path)) return path;
  }
}

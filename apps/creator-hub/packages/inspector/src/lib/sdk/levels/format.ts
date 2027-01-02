import { Name } from '@dcl/ecs';

import { msg } from '../../i18n/msg';
import { withAssetDir } from '../../data-layer/host/fs-utils';

/** Every level has a folder of its own here, with this file in it. */
export const LEVELS_DIR = withAssetDir('levels');
/** Never a name that ends in `.composite`: a scene build loads all of those. */
export const FILE_NAME = 'level.json';
const FORMAT = 1;
/** Entities below this one are the scene's root, the player and others that scenes share. */
export const FIRST_PART = 512;

/** A level as it is on disk. The entities of `composite` are its parts. */
export type LevelFile = {
  format: number;
  id: string;
  name: string;
  composite: CompositeJson;
};

export type CompositeJson = {
  version: number;
  components: { name: string; jsonSchema?: unknown; data: Record<string, unknown> }[];
};

export class LevelFormatError extends Error {}
/** There is nothing wrong with the file, but this version of the editor can't read it. */
export class NewerFormatError extends LevelFormatError {}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseLevelFile(text: string): LevelFile {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw new LevelFormatError(msg('The file is not valid JSON'));
  }
  if (!isObject(file) || typeof file.format !== 'number') {
    throw new LevelFormatError(msg('The file is not a level'));
  }
  if (file.format > FORMAT) {
    throw new NewerFormatError(msg('The level was made with a newer Creator Hub'));
  }
  const { format, id, name, composite } = file;
  const isValid =
    typeof id === 'string' &&
    id !== '' &&
    typeof name === 'string' &&
    isObject(composite) &&
    Array.isArray(composite.components) &&
    composite.components.every(
      component =>
        isObject(component) && typeof component.name === 'string' && isObject(component.data),
    );
  if (!isValid) throw new LevelFormatError(msg('The level is missing some of its contents'));
  return { format, id, name, composite: composite as CompositeJson };
}

export function writeLevelFile(file: Omit<LevelFile, 'format'>): string {
  const { id, name, composite } = file;
  return `${JSON.stringify({ format: FORMAT, id, name, composite }, null, 2)}\n`;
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

/** A 53-bit hash (cyrb53): two versions of one level must differ, nothing depends on more. */
export function hash(text: string): string {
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

/** A name for a file of the level. Ids can have characters that not every system takes in one. */
export function toFileName(id: string): string {
  const name = id.replace(/[^\w-]/g, '_');
  return name === id ? id : `${name}-${hash(id)}`;
}

/**
 * Tells one version of a level's contents from another. Its name, which its top has too, is not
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

export const isLevelPath = (path: string) =>
  path.startsWith(`${LEVELS_DIR}/`) && path.endsWith(`/${FILE_NAME}`);

/** Folders that builds, or the ignore list of a published scene, leave out. */
const LEFT_OUT = ['bin', 'dist', 'export', 'thumbnails', 'dclcontext', 'dockerfile', 'sdk-skills'];

/** A name for a folder, which every system can have. */
export const toSlug = (name: string) =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'level';

/** A path for a new level, in a folder that none of `taken` is in. */
export function getNewLevelPath(name: string, taken: readonly string[]): string {
  const slug = toSlug(name);
  const used = new Set(taken.map(path => path.toLowerCase()));
  for (const folder of LEFT_OUT) used.add(`${LEVELS_DIR}/${folder}/${FILE_NAME}`);
  for (let count = 1; ; count++) {
    const path = `${LEVELS_DIR}/${count === 1 ? slug : `${slug}-${count}`}/${FILE_NAME}`;
    if (!used.has(path)) return path;
  }
}

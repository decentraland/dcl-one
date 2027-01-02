import { t } from '../../../i18n';
import { externalUris, readModelHeader } from '../../../../components/ImportAsset/compression';
import { normalizePath, normalizeScenePath } from '../../../utils/path-utils';
import type { CompositeJson } from '../format';
import { FILE_NAME } from '../format';
import type { TextKind } from './component-files';
import { readTexts } from './component-files';
import { getImportCandidates, getPackageName, readScript } from './script-files';

/** Null for a file that isn't there. Throws for one that is there and can't be read. */
export type ReadFile = (path: string) => Promise<Uint8Array | null>;

export type FoundFile = {
  content: Uint8Array;
  /** The files that this one names by where they are from it. */
  needs: Set<string>;
};

/** Where a file is named. */
export type Mention = {
  /** The file that names it, or null for the level itself. */
  by: string | null;
  /** From where `by` is, or the path for the level itself. */
  name: string;
};

export type FoundFiles = {
  /** By their path, in the order they were found. */
  files: Map<string, FoundFile>;
  /** The path that each text of the levels stands for. */
  paths: Map<string, string>;
  /** The packages that scripts import. */
  packages: Set<string>;
  /** What is named and isn't there, where the level is of use without it, such as a texture. */
  missing: Map<string, Mention[]>;
  /** What the code of scripts names in a text. It is not one of `files` for that. */
  named: Set<string>;
};

/** Says what is wrong with the files of a level, in words for the creator. */
export class LevelFilesError extends Error {}

export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** An address such as `https:` or `data:`. */
export const isAddress = (text: string) => /^([a-z][a-z\d+.-]*:|\/\/)/i.test(text);

/** The path of the file that a text stands for, or null when it can't be one. */
export type ToPath = (text: string, kind: TextKind) => string | null;

/** A text that may be anything is only taken for a file when it looks like one of the scene. */
const toScenePath: ToPath = (text, kind) => {
  if (!text || isAddress(text)) return null;
  const path = normalizeScenePath(text);
  return kind === 'file' || /^assets\/.+\.\w+$/.test(path) ? path : null;
};

/**
 * Finds every file that the levels need: the ones they name, and the ones that those need in turn.
 * Throws a `LevelFilesError` when one is missing without which they can't work.
 */
export async function findFiles(
  composites: Iterable<CompositeJson>,
  read: ReadFile,
  toPath: ToPath = toScenePath,
): Promise<FoundFiles> {
  const found: FoundFiles = {
    files: new Map(),
    paths: new Map(),
    packages: new Set(),
    missing: new Map(),
    named: new Set(),
  };

  const add = async (path: string): Promise<boolean> => {
    if (found.files.has(path)) return true;
    const content = await read(path);
    if (!content) return false;
    // A scene takes every file with this name in the folder of its levels for a level.
    if (nameOf(path).toLowerCase() === FILE_NAME) {
      throw new LevelFilesError(t('{path} needs another name to come along', { path }));
    }
    const file: FoundFile = { content, needs: new Set() };
    found.files.set(path, file);
    if (/\.(glb|gltf)$/i.test(path)) await addModelFiles(path, file);
    else if (/\.[cm]?[jt]sx?$/i.test(path)) await addScriptFiles(path, file);
    else if (/composite\.json$/i.test(path)) await addItemFiles(path, file);
    return true;
  };

  const addMissing = (path: string, mention: Mention) =>
    found.missing.set(path, [...(found.missing.get(path) ?? []), mention]);

  const addModelFiles = async (path: string, { content, needs }: FoundFile) => {
    const header = await readModelHeader(new Blob([new Uint8Array(content)]));
    if (!header) return;
    for (const uri of [...externalUris(header, 'buffers'), ...externalUris(header, 'images')]) {
      if (isAddress(uri)) continue;
      const name = decode(uri);
      const file = resolve(path, name);
      if (await add(file)) needs.add(file);
      else addMissing(file, { by: path, name });
    }
  };

  // Only a scene has a root that imports can start from. In a level's own folder, a file at the
  // top of it can have the name of the package that it imports.
  const hasRoot = toPath === toScenePath;

  const addScriptFiles = async (path: string, { content, needs }: FoundFile) => {
    let source;
    try {
      source = readScript(path, new TextDecoder().decode(content));
    } catch (cause) {
      throw new LevelFilesError(t('{path} has a mistake in its code', { path }), { cause });
    }
    for (const name of source.named) if (await read(name)) found.named.add(name);
    for (const imported of source.imports) {
      const canBeFile = hasRoot || imported.startsWith('.');
      const file = canBeFile ? await addFirst(getImportCandidates(path, imported)) : null;
      if (file !== null && imported.startsWith('.')) {
        needs.add(file);
      } else if (file !== null) {
        throw new LevelFilesError(
          t(
            '{path} imports "{imported}". Write where that is from the script, such as "./{file}"',
            { path, imported, file: nameOf(imported) },
          ),
        );
      } else if (imported.startsWith('.')) {
        throw new LevelFilesError(
          t('{path} imports "{imported}", which is missing', { path, imported }),
        );
      } else {
        const name = getPackageName(imported);
        if (name) found.packages.add(name);
      }
    }
  };

  /** An item that an action adds to the scene names its files by the folder it is in. */
  const addItemFiles = async (path: string, { content, needs }: FoundFile) => {
    const text = new TextDecoder().decode(content);
    for (const [, name] of text.matchAll(/"\{assetPath\}\/([^"\\]+)"/g)) {
      const file = resolve(path, name);
      if (await add(file)) needs.add(file);
      else addMissing(file, { by: path, name });
    }
  };

  const addFirst = async (candidates: readonly string[]) => {
    for (const path of candidates) if (await add(path)) return path;
    return null;
  };

  for (const [text, kind] of readTexts(composites)) {
    const path = toPath(text, kind);
    if (path === null) continue;
    if (await add(path)) found.paths.set(text, path);
    else if (kind === 'file') throw new LevelFilesError(t('{path} is missing', { path }));
    else addMissing(path, { by: null, name: path });
  }
  return found;
}

/** The path of a file that `from` names. */
export const resolve = (from: string, uri: string) =>
  normalizePath(`${from.slice(0, from.lastIndexOf('/') + 1)}${uri}`);

function decode(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

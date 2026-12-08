import fs from 'node:fs/promises';
import nodePath from 'node:path';

import { isInside } from './paths';

/**
 * Resolves `relativePath` against `base` and returns it only if it stays inside `base`.
 *
 * @throws if absolute, outside `base`, or reached through a symlink that points outside `base` (even a dangling one).
 */
export async function resolveWithin(base: string, relativePath: string) {
  if (nodePath.isAbsolute(relativePath)) {
    throw new Error(`Path is not relative: ${relativePath}`);
  }

  const resolvedBase = nodePath.resolve(base);
  const resolved = nodePath.resolve(resolvedBase, relativePath);

  assertInside(resolvedBase, resolved, relativePath);

  const realBase = await realpathOrNull(resolvedBase);
  if (!realBase) {
    return resolved;
  }

  assertInside(realBase, await realpathOfNearestAncestor(resolved, relativePath), relativePath);

  return resolved;
}

/**
 * Canonical path of `target`, or of its closest existing ancestor, so the check also works for paths about to be created.
 *
 * @throws if a component is a dangling symlink: `realpath` cannot tell it from an absent path, while `writeFile` and `mkdir` follow it.
 */
async function realpathOfNearestAncestor(target: string, original: string) {
  let current = target;

  for (;;) {
    const real = await realpathOrNull(current);
    if (real) return real;

    if (await isSymbolicLink(current)) {
      throw new Error(`Path is a broken symbolic link: ${original}`);
    }

    const parent = nodePath.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function isSymbolicLink(path: string) {
  try {
    return (await fs.lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertInside(base: string, resolved: string, original: string) {
  if (!isInside(base, resolved)) {
    throw new Error(`Path is outside its allowed directory: ${original}`);
  }
}

async function realpathOrNull(path: string) {
  try {
    return await fs.realpath(path);
  } catch {
    return null;
  }
}

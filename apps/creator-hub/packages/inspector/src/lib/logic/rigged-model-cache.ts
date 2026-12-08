import type { RiggedModel } from './wearable-models';
import { readRiggedModel } from './wearable-models';

export type ReadFileRange = (path: string, offset: number, length: number) => Promise<Uint8Array>;

type ForgetListener = (paths: readonly string[] | undefined) => void;

const MAX_PARALLEL_READS = 3;
const results = new Map<string, Promise<RiggedModel | undefined>>();
const listeners = new Set<ForgetListener>();
const queue: (() => void)[] = [];
let active = 0;

function pump() {
  while (active < MAX_PARALLEL_READS && queue.length) {
    active++;
    queue.shift()!();
  }
}

/**
 * The scene model at `path` when it is a rigged wearable. Each file is read once, three at a time.
 */
export function detectRiggedModel(
  path: string,
  read: ReadFileRange,
): Promise<RiggedModel | undefined> {
  const cached = results.get(path);
  if (cached) return cached;
  const result = new Promise<RiggedModel | undefined>(resolve => {
    queue.push(() => {
      void readRiggedModel((offset, length) => read(path, offset, length))
        .catch(() => {
          if (results.get(path) === result) results.delete(path);
          return undefined;
        })
        .then(resolve)
        .finally(() => {
          active--;
          pump();
        });
    });
    pump();
  });
  results.set(path, result);
  return result;
}

/**
 * Drops the cached answers for `paths` (all when omitted) so `detectRiggedModel` reads them again.
 */
export function forgetRiggedModels(paths?: readonly string[]): void {
  if (paths) {
    if (!paths.length) return;
    for (const path of paths) results.delete(path);
  } else {
    results.clear();
  }
  for (const listener of listeners) listener(paths);
}

export function onRiggedModelsForgotten(listener: ForgetListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

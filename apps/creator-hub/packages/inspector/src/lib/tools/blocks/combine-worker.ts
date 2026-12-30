/**
 * The entry of `public/blocks-worker.js`: it combines shapes off the page, so the page never
 * carries the library that does it.
 */
import Module from 'manifold-3d';
import wasmFile from 'manifold-3d/manifold.wasm';

import type { CombineRequest } from './combine';
import { combineShapes } from './combine';

let manifold: ReturnType<typeof Module> | null = null;

/** Loaded once; a load that failed is tried again with the next request. */
const load = () => {
  manifold ??= Module({
    locateFile: () => new URL(wasmFile, self.location.href).href,
  }).then(
    m => {
      m.setup();
      return m;
    },
    e => {
      manifold = null;
      throw e;
    },
  );
  return manifold;
};

self.onmessage = async ({ data }: MessageEvent<{ id: number; request: CombineRequest }>) => {
  try {
    self.postMessage({ id: data.id, result: combineShapes(await load(), data.request) });
  } catch (e) {
    self.postMessage({ id: data.id, error: e instanceof Error ? e.message : String(e) });
  }
};

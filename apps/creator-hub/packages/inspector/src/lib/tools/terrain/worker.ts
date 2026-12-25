/**
 * The terrain worker's entry, bundled on its own as `public/terrain-worker.js`: it runs a
 * `TerrainEngine` and answers each request in the order it came.
 */
import type { EngineRequest } from './engine';
import { TerrainEngine, buffersOf } from './engine';

type Incoming = { id: number; request: EngineRequest };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Incoming>) => void) | null;
  postMessage: (message: unknown, transfer: Transferable[]) => void;
};

const engine = new TerrainEngine();

scope.onmessage = ({ data: { id, request } }) => {
  try {
    const result = engine.handle(request);
    scope.postMessage({ id, result }, buffersOf(result));
  } catch (e) {
    scope.postMessage({ id, error: e instanceof Error ? e.message : String(e) }, []);
  }
};

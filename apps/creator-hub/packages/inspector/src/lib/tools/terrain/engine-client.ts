/**
 * The session's handle on a `TerrainEngine`: in a worker where the page can start one
 * (`public/terrain-worker.js`, beside the inspector's bundle), in the page itself otherwise
 * (tests, a host that serves no worker). Requests are answered in the order they are sent.
 */
import type { EngineReply, EngineRequest } from './engine';
import { t } from '../../i18n';
import { TerrainEngine, buffersOf } from './engine';

export const TERRAIN_WORKER_FILE = 'terrain-worker.js';

export type TerrainEngineClient = {
  request<K extends EngineRequest['kind']>(
    request: Extract<EngineRequest, { kind: K }>,
  ): Promise<EngineReply[K]>;
  /** Whether the work runs off the main thread. */
  readonly inWorker: boolean;
  dispose(): void;
};

/** An engine in the page: the same answers, on the main thread. */
export function inlineEngine(): TerrainEngineClient {
  const engine = new TerrainEngine();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    inWorker: false,
    request(request) {
      const run = chain.then(() => engine.handle(request));
      chain = run.catch(() => {});
      return run;
    },
    dispose() {},
  };
}

type Pending = { resolve: (value: never) => void; reject: (error: Error) => void };

/**
 * An engine in a worker loaded from `url`, or the page's own when the worker can't start or
 * fails: every request then runs again in the page, from the field the session sends next.
 */
export function workerEngine(url: string | URL, onFallback?: () => void): TerrainEngineClient {
  let worker: Worker | null = null;
  try {
    worker = new Worker(url);
  } catch {
    onFallback?.();
    return inlineEngine();
  }
  let fallback: TerrainEngineClient | null = null;
  let next = 1;
  const pending = new Map<number, Pending>();
  const fail = (message: string) => {
    worker?.terminate();
    worker = null;
    for (const p of pending.values()) p.reject(new Error(message));
    pending.clear();
    fallback = inlineEngine();
    onFallback?.();
  };
  worker.onmessage = ({ data }: MessageEvent<{ id: number; result?: unknown; error?: string }>) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.error !== undefined) p.reject(new Error(data.error));
    else p.resolve(data.result as never);
  };
  worker.onerror = event => {
    event.preventDefault();
    fail(event.message || t('The terrain worker stopped'));
  };
  return {
    get inWorker() {
      return worker !== null;
    },
    request(request) {
      if (fallback || !worker) return (fallback ?? inlineEngine()).request(request);
      const id = next++;
      const reply = new Promise<never>((resolve, reject) => pending.set(id, { resolve, reject }));
      worker.postMessage({ id, request }, buffersOf(request));
      return reply;
    },
    dispose() {
      worker?.terminate();
      worker = null;
      for (const p of pending.values()) p.reject(new Error(t('The terrain session ended')));
      pending.clear();
    },
  };
}

/** The engine for an editor page: a worker beside the inspector's bundle where possible. */
export function startTerrainEngine(onFallback?: () => void): TerrainEngineClient {
  if (typeof Worker === 'undefined' || typeof location === 'undefined') return inlineEngine();
  return workerEngine(new URL(TERRAIN_WORKER_FILE, location.href), onFallback);
}

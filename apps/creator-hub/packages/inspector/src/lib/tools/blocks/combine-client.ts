import type { CombineRequest, Combined } from './combine';

import { t } from '../../i18n';

const WORKER_FILE = 'blocks-worker.js';

export type Combiner = {
  combine(request: CombineRequest): Promise<Combined>;
  dispose(): void;
};

/** Combines shapes in a worker that starts with the first request. */
export function createCombiner(): Combiner {
  let worker: Worker | null = null;
  let next = 1;
  const pending = new Map<
    number,
    { resolve(result: Combined): void; reject(error: Error): void }
  >();
  const stop = (message: string) => {
    worker?.terminate();
    worker = null;
    for (const p of pending.values()) p.reject(new Error(message));
    pending.clear();
  };
  const start = () => {
    const started = new Worker(new URL(WORKER_FILE, location.href));
    started.onmessage = ({
      data: { id, result, error },
    }: MessageEvent<{ id: number; result?: Combined; error?: string }>) => {
      const p = pending.get(id);
      pending.delete(id);
      if (result) p?.resolve(result);
      else p?.reject(new Error(error));
    };
    // The next request starts another one.
    started.onerror = event => {
      event.preventDefault();
      stop(t('The blocks could not be combined. Try again.'));
    };
    return started;
  };
  return {
    combine: request =>
      new Promise((resolve, reject) => {
        worker ??= start();
        const id = next++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, request });
      }),
    dispose: () => stop(t('The Blocks tool closed')),
  };
}

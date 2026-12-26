import type { IEngine } from '@dcl/ecs';

const listeners = new WeakMap<IEngine, Set<() => void>>();

/** Runs `listener` before each edit leaves for the scene, so what it changes is part of the edit. */
export function onBeforeDispatch(engine: IEngine, listener: () => void): () => void {
  const own = listeners.get(engine) ?? new Set();
  listeners.set(engine, own.add(listener));
  return () => own.delete(listener);
}

export function notifyBeforeDispatch(engine: IEngine): void {
  for (const listener of [...(listeners.get(engine) ?? [])]) listener();
}

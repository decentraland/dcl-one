import type { SceneRpcClient } from './scene/client';

/**
 * The scene RPC channel of the Inspector iframe on screen, or `null`. Thunks that must talk to the
 * open editor (publishing flushes writes first) never see the iframe, so the channel is held here.
 *
 * A leaf module on purpose: importing it from a store slice would close an import cycle through
 * `modules/rpc`.
 */
let activeSceneClient: SceneRpcClient | null = null;

export function setActiveSceneClient(client: SceneRpcClient | null): void {
  activeSceneClient = client;
}

export function clearActiveSceneClient(client: SceneRpcClient): void {
  if (activeSceneClient === client) activeSceneClient = null;
}

export function getActiveSceneClient(): SceneRpcClient | null {
  return activeSceneClient;
}

const readyWaiters = new Set<() => void>();

export function notifyActiveSceneReady(client: SceneRpcClient): void {
  if (activeSceneClient !== client) return;
  const waiters = [...readyWaiters];
  readyWaiters.clear();
  for (const resolve of waiters) resolve();
}

export type ReadyWait = {
  ready: Promise<void>;
  cancel: () => void;
};

export function waitForActiveSceneReady(): ReadyWait {
  let onReady: () => void = () => undefined;
  const ready = new Promise<void>(resolve => {
    onReady = resolve;
  });
  readyWaiters.add(onReady);
  return { ready, cancel: () => readyWaiters.delete(onReady) };
}

export function pendingReadyWaiters(): number {
  return readyWaiters.size;
}

import { useCallback, useEffect, useRef, useState } from 'react';

import { SceneToolError } from '/@/lib/sceneTools';

export type SceneDataState<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  /** The server refused this wallet: the section shows why and stays read-only. */
  | { status: 'refused'; reason: string }
  /** This network has no service for the section. */
  | { status: 'unavailable'; reason: string }
  | { status: 'failed'; reason: string };

export function toFailure(error: unknown): Exclude<SceneDataState<never>, { status: 'loading' }> {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof SceneToolError) {
    if (error.refused) return { status: 'refused', reason };
    if (error.status === -1) return { status: 'unavailable', reason };
  }
  return { status: 'failed', reason };
}

/**
 * Loads one section's data from the server and reloads it after a change. A refusal (401/403) is
 * kept apart from a failure: the server has the final say on who may manage a scene.
 */
export function useSceneData<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<SceneDataState<T>>({ status: 'loading' });
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    try {
      const data = await load();
      if (request === latest.current) setState({ status: 'ready', data });
    } catch (error) {
      if (request === latest.current) setState(toFailure(error));
    }
    // The caller names what `load` reads, as with `useEffect`; `load` itself is a new closure each render.
  }, deps);

  useEffect(() => {
    setState({ status: 'loading' });
    void reload();
    return () => {
      latest.current++;
    };
  }, [reload]);

  return { state, reload };
}

/** Runs one change (add, remove, reset); returns the error message, or `null` when it went through. */
export function useSceneAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, clearError: () => setError(null) };
}

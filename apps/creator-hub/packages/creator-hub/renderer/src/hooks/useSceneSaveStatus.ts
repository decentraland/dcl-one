import { useCallback, useEffect, useRef, useState } from 'react';

import { editor } from '#preload';

export type SceneSaveStatus = 'idle' | 'saving' | 'saved';

export const MIN_SAVING_MS = 600;
/**
 * A write counts as the last only after a quiet period: a later edit can still be on its way to
 * the data layer's 100 ms throttle.
 */
export const SAVE_QUIET_MS = 300;
export const SAVE_EVENT_TIMEOUT_MS = 5000;

export function useSceneSaveStatus(projectPath: string | undefined) {
  const [status, setStatus] = useState<SceneSaveStatus>('idle');
  const savingSince = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const settleIn = useCallback((next: SceneSaveStatus, delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      savingSince.current = null;
      setStatus(next);
    }, delay);
  }, []);

  const markEdited = useCallback(() => {
    savingSince.current ??= Date.now();
    setStatus('saving');
    settleIn('idle', SAVE_EVENT_TIMEOUT_MS);
  }, [settleIn]);

  useEffect(() => {
    savingSince.current = null;
    setStatus('idle');
    if (!projectPath) return;
    const unsubscribe = editor.onProjectSceneSaved(({ path }) => {
      if (path !== projectPath || savingSince.current === null) return;
      const shown = Date.now() - savingSince.current;
      settleIn('saved', Math.max(SAVE_QUIET_MS, MIN_SAVING_MS - shown));
    });
    return () => {
      unsubscribe();
      clearTimeout(timer.current);
    };
  }, [projectPath, settleIn]);

  return { status, markEdited };
}

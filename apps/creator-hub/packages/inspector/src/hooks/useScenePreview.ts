import { useEffect, useState } from 'react';

import { useAppSelector } from '../redux/hooks';
import { isScenePreviewStarted } from '../redux/ui';
import { useSdk } from './sdk/useSdk';

export type ScenePreviewState = 'stopped' | 'running' | 'paused';

/**
 * The 3D preview's state for renderers that run the scene (Bevy). A self-frozen scene (runtime error, 2D mode) reads as paused.
 * Null when the renderer cannot run the scene.
 */
export function useScenePreview(): ScenePreviewState | null {
  const sceneRun = useSdk()?.renderer.sceneRun;
  const started = useAppSelector(isScenePreviewStarted);
  const [running, setRunning] = useState<boolean>(sceneRun?.isRunning() ?? false);

  useEffect(() => {
    if (!sceneRun) return;
    setRunning(sceneRun.isRunning());
    return sceneRun.onRunChange(setRunning);
  }, [sceneRun]);

  if (!sceneRun) return null;
  if (running) return 'running';
  return started ? 'paused' : 'stopped';
}

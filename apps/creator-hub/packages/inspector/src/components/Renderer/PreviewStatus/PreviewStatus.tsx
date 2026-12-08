import React, { useEffect, useRef, useState } from 'react';
import { cx } from '../../../lib/utils/cx';

import { useSdk } from '../../../hooks/sdk/useSdk';
import { useScenePreview } from '../../../hooks/useScenePreview';
import { useAppSelector } from '../../../redux/hooks';
import { getScenePreviewRuns, isScenePreviewStarted } from '../../../redux/ui';

import styles from './PreviewStatus.module.css';

export const CAMERA_TOAST_MS = 4000;
export const CAMERA_TOAST_RUNS = 3;

/**
 * The viewport side of the Bevy scene preview. Run attaches the camera to the player and Stop returns
 * it to the free camera; while running, viewport input reaches the scene (Shift+C still switches camera).
 */
const PreviewStatus: React.FC = () => {
  const renderer = useSdk()?.renderer;
  const editorCamera = renderer?.editorCamera;
  const interaction = renderer?.interaction;
  const state = useScenePreview();
  const started = useAppSelector(isScenePreviewStarted);
  const runs = useAppSelector(getScenePreviewRuns);
  const [toastVisible, setToastVisible] = useState(false);
  const seenRuns = useRef(runs);
  const wasStarted = useRef(started);

  useEffect(() => {
    if (runs === seenRuns.current) return;
    seenRuns.current = runs;
    editorCamera?.setMode('avatar');
    if (!editorCamera || runs > CAMERA_TOAST_RUNS) return;
    setToastVisible(true);
    const timer = setTimeout(() => setToastVisible(false), CAMERA_TOAST_MS);
    return () => clearTimeout(timer);
  }, [runs, editorCamera]);

  useEffect(() => {
    const stopped = wasStarted.current && !started;
    wasStarted.current = started;
    if (!stopped) return;
    setToastVisible(false);
    if (editorCamera?.getMode() === 'avatar') editorCamera.setMode('free');
  }, [started, editorCamera]);

  useEffect(() => {
    if (!interaction || !state) return;
    const editing = state !== 'running';
    if (interaction.isEditingEnabled() !== editing) interaction.setEditingEnabled(editing);
  }, [state, interaction]);

  if (!state) return null;
  return (
    <>
      {state !== 'stopped' && (
        <div
          className={cx(styles.outline, styles[state])}
          aria-hidden
        />
      )}
      {toastVisible && (
        <div
          className={styles.toast}
          role="status"
        >
          Camera following player · Shift+C for free camera
        </div>
      )}
    </>
  );
};

export default React.memo(PreviewStatus);

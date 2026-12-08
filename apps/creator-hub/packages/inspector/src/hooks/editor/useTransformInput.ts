import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { TransformInputMode, TransformInputState } from '../../lib/logic/transform-input';
import {
  computeTransformInputEdits,
  createTransformInputState,
  formatTransformInputEntry,
  formatTransformInputHint,
  formatTransformInputResult,
  reduceTransformInputKey,
  setTransformInputArmed,
  TRANSFORM_INPUT_MODE_KEYS,
} from '../../lib/logic/transform-input';
import { GizmoType } from '../../lib/utils/gizmo';
import { useAppSelector } from '../../redux/hooks';
import { areGizmosDisabled, getHiddenPanels } from '../../redux/ui';
import { PanelName } from '../../redux/ui/types';
import type { SdkContextValue } from '../../lib/sdk/context';
import { useEntitiesWith } from '../sdk/useEntitiesWith';

const GIZMO_FOR_MODE: Record<TransformInputMode, GizmoType> = {
  position: GizmoType.POSITION,
  rotation: GizmoType.ROTATION,
  scale: GizmoType.SCALE,
};

const RESULT_TOAST_MS = 2200;

function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element?.tagName) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export interface TransformInputView {
  entry: string | null;
  hint: string | null;
  result: string | null;
}

/**
 * Numeric transform entry: `R X 15 ⏎` rotates the selection 15° about X.
 * Also owns the gizmo hotkeys (M/G, R, X), since the tool key arms the modal and the two must share a listener.
 * Capture-phase on `document`, so the modal claims keys before the editor's `document.body` handlers.
 */
export function useTransformInput(sdk: SdkContextValue | null): TransformInputView {
  const [state, setState] = useState<TransformInputState | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [isSpawnAreaSelected, setIsSpawnAreaSelected] = useState(false);

  const selectedEntities = useEntitiesWith(components => components.Selection);
  const gizmosDisabled = useAppSelector(areGizmosDisabled);
  const hiddenPanels = useAppSelector(getHiddenPanels);
  const isUIDesignerOpen = !hiddenPanels[PanelName.UI_DESIGNER];

  const spawnPointManager = sdk?.renderer.spawnPoints;
  useEffect(() => {
    if (!spawnPointManager) return;
    setIsSpawnAreaSelected(spawnPointManager.getSelectedIndex() !== null);
    return spawnPointManager.onSelectionChange(({ index }) =>
      setIsSpawnAreaSelected(index !== null),
    );
  }, [spawnPointManager]);

  const enabled =
    !!sdk &&
    selectedEntities.length > 0 &&
    !gizmosDisabled &&
    !isUIDesignerOpen &&
    !isSpawnAreaSelected;

  // Keyed by ids: useEntitiesWith returns a new array on every Selection write, arming included.
  const selectionKey = useMemo(() => selectedEntities.join(','), [selectedEntities]);

  const setGizmo = useCallback(
    (gizmo: GizmoType) => {
      if (!sdk || selectedEntities.length === 0) return;
      // The first entity's gizmo is canonical; the renderer's gizmo mode is global.
      sdk.operations.updateValue(sdk.components.Selection, selectedEntities[0], { gizmo });
      void sdk.operations.dispatch();
    },
    [sdk, selectedEntities],
  );

  const commit = useCallback(
    (committed: TransformInputState, amount: number) => {
      if (!sdk) return;
      const { Transform } = sdk.components;
      const edits = computeTransformInputEdits(
        selectedEntities,
        entity => Transform.getOrNull(entity),
        { mode: committed.mode, axis: committed.axis, amount },
      );
      if (edits.length === 0) return;
      // Typed values are exact, so snapping is skipped; drags snap on the reverse channel.
      for (const edit of edits) {
        sdk.operations.updateValue(Transform, edit.entity, edit.transform);
      }
      void sdk.operations.dispatch();
      setResult(formatTransformInputResult(committed.mode, committed.axis, amount));
    },
    [sdk, selectedEntities],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!enabled) {
        setState(null);
        return;
      }

      // Judged against this state; `state` is stale once the grammar releases.
      const armed = state;

      if (armed) {
        const outcome = reduceTransformInputKey(armed, event.key);
        if (outcome.kind !== 'release') {
          event.preventDefault();
          event.stopPropagation();
          if (outcome.kind === 'state') setState(outcome.state);
          else if (outcome.kind === 'commit') {
            commit(armed, outcome.amount);
            setState(null);
          } else setState(null);
          return;
        }
        setState(null);
      }

      // No auto-repeat for tool keys: it would thrash the gizmo on and off.
      if (event.repeat) return;

      const mode = TRANSFORM_INPUT_MODE_KEYS[event.key.toLowerCase()];
      if (!mode) return;
      event.preventDefault();
      const gizmo = GIZMO_FOR_MODE[mode];
      const active = sdk?.components.Selection.getOrNull(selectedEntities[0])?.gizmo;
      // Pressing the active tool's key again returns to free movement unless a value was typed.
      const isBlankEntry = !armed || (armed.axis === null && armed.digits === '');
      if (active === gizmo && isBlankEntry) {
        setGizmo(GizmoType.FREE);
        setState(null);
        return;
      }
      setGizmo(gizmo);
      setState(createTransformInputState(mode));
    },
    [enabled, state, commit, setGizmo, sdk, selectedEntities],
  );

  const handlerRef = useRef(handleKeyDown);
  useLayoutEffect(() => {
    handlerRef.current = handleKeyDown;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handlerRef.current(event);
    const onPointerDown = () => setState(null);
    document.addEventListener('keydown', onKeyDown, { capture: true });
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    return () => {
      document.removeEventListener('keydown', onKeyDown, { capture: true });
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
    };
  }, []);

  // Under Bevy the viewport is an iframe, so its clicks never reach this document; the reverse channel reports them.
  useEffect(() => {
    const events = sdk?.renderer.events;
    if (!events) return;
    const close = () => setState(null);
    events.on('pick', close);
    events.on('gizmoDrag', close);
    events.on('gizmoCommit', close);
    return () => {
      events.off('pick', close);
      events.off('gizmoDrag', close);
      events.off('gizmoCommit', close);
    };
  }, [sdk]);

  useEffect(() => setState(null), [selectionKey]);
  useEffect(() => {
    if (!enabled) setState(null);
  }, [enabled]);

  useEffect(() => {
    setTransformInputArmed(state !== null);
    return () => setTransformInputArmed(false);
  }, [state]);

  useEffect(() => {
    if (result === null) return;
    const timeout = setTimeout(() => setResult(null), RESULT_TOAST_MS);
    return () => clearTimeout(timeout);
  }, [result]);

  return {
    entry: state ? formatTransformInputEntry(state) : null,
    hint: state ? formatTransformInputHint(state) : null,
    result,
  };
}

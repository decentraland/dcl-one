import React, { useEffect, useCallback, useMemo } from 'react';
import { type Entity, type PBTween, TweenLoop } from '@dcl/ecs';
import { type Action, type ActionPayload, type ActionType, getJson } from '@dcl/asset-packs';
import { t } from '../../../../../lib/i18n';
import { type WithSdkProps, withSdk } from '../../../../../hoc/withSdk';
import { useArrayState } from '../../../../../hooks/useArrayState';
import { useComponentValue } from '../../../../../hooks/sdk/useComponentValue';
import {
  getPlatformDistance,
  toPlatformMove,
} from '../../../../../lib/sdk/operations/platform-tween';
import { Block } from '../../../../Block';
import { CheckboxField, RangeField } from '../../../../ui';
import { getPartialPayload } from '../../../ActionInspector/utils';
import { addTweenSequence } from '../../../TweenInspector/utils';

type TweenAction = [number, Action];
type TweenActionsMap = Map<string, TweenAction>;

export default React.memo(
  withSdk<WithSdkProps & { entity: Entity }>(({ sdk, entity }) => {
    const { Actions, Config, Transform, Tween, TweenSequence } = sdk.components;
    const [tweenComponent, setTweenComponentValue] = useComponentValue(entity, Tween);
    const [tweenSequenceComponent, setTweenSequenceComponentValue] = useComponentValue(
      entity,
      TweenSequence,
    );
    const [actionComponent, setActionComponentValue, isActionComponentEqual] = useComponentValue(
      entity,
      Actions,
    );
    const [actions, _, modifyAction] = useArrayState<Action>(
      actionComponent === null ? [] : actionComponent.value,
    );
    const config = useMemo(() => Config.get(entity), [entity]);
    const isHorizontal = config.componentName === 'Horizontal Platform';

    const availableTweenActions: TweenActionsMap = useMemo(() => {
      const mappedActions = new Map<string, TweenAction>();

      for (let actionIdx = 0; actionIdx < actions.length; actionIdx++) {
        const action = actions[actionIdx];

        if (action.type === 'start_tween') {
          if (action.name === 'Tween to Start') {
            mappedActions.set('start', [actionIdx, action]);
          } else if (action.name === 'Tween to End') {
            mappedActions.set('end', [actionIdx, action]);
          }
        }
      }

      return mappedActions;
    }, [actions]);

    useEffect(() => {
      if (!actionComponent) return;

      if (!isActionComponentEqual({ ...actionComponent, value: actions })) {
        setActionComponentValue({ ...actionComponent, value: [...actions] });
      }
    }, [actionComponent, actions, isActionComponentEqual, setActionComponentValue]);

    const handleUpdateActionsDistance = useCallback(
      (distance: number) => {
        const updateTweenAction = (type: 'start' | 'end', distance: number) => {
          const actionEntry = availableTweenActions.get(type);
          if (!actionEntry) return;

          const [actionIdx, action] = actionEntry;
          const payload = getPartialPayload<ActionType.START_TWEEN>(action);
          const direction = type === 'start' ? -1 : 1;

          modifyAction(actionIdx, {
            ...action,
            jsonPayload: getJson<ActionType.START_TWEEN>({
              ...payload,
              end: {
                x: isHorizontal ? distance * direction : 0,
                y: !isHorizontal ? distance * direction : 0,
                z: 0,
              },
            } as ActionPayload<ActionType.START_TWEEN>),
          });
        };

        updateTweenAction('start', distance);
        updateTweenAction('end', distance);
      },
      [availableTweenActions, modifyAction, isHorizontal],
    );

    const handleUpdateActionsDuration = useCallback(
      (duration: number) => {
        availableTweenActions.forEach(([actionIdx, action]) => {
          const payload = getPartialPayload<ActionType.START_TWEEN>(action);
          modifyAction(actionIdx, {
            ...action,
            jsonPayload: getJson<ActionType.START_TWEEN>({
              ...payload,
              duration,
            } as ActionPayload<ActionType.START_TWEEN>),
          });
        });
      },
      [availableTweenActions, modifyAction],
    );

    const distance = useMemo(
      () =>
        tweenComponent?.mode?.$case === 'move'
          ? getPlatformDistance(tweenComponent.mode.move, isHorizontal)
          : 0,
      [tweenComponent, isHorizontal],
    );

    // A platform saved by an older editor can have a Tween that starts where it no longer stands,
    // so each edit also sets the start.
    const editTween = useCallback(
      (changes: Partial<PBTween>, newDistance = distance) => {
        if (!tweenComponent) return;
        const position = Transform.getOrNull(entity)?.position;
        const mode: PBTween['mode'] =
          tweenComponent.mode?.$case === 'move' && position
            ? { $case: 'move', move: toPlatformMove(position, newDistance, isHorizontal) }
            : tweenComponent.mode;
        setTweenComponentValue({ ...tweenComponent, ...changes, mode });
      },
      [Transform, distance, entity, isHorizontal, setTweenComponentValue, tweenComponent],
    );

    const handleTweenChangeDistance = useCallback(
      (e: React.ChangeEvent<HTMLElement>) => {
        if (tweenComponent?.mode?.$case !== 'move') return;

        const { value } = e.target as HTMLInputElement;
        const distance = parseFloat(value);

        editTween({}, distance);

        // Sync Actions distance with the TweenComponent distance
        handleUpdateActionsDistance(distance);
      },
      [tweenComponent, editTween, handleUpdateActionsDistance],
    );

    const handleTweenChangeDuration = useCallback(
      (e: React.ChangeEvent<HTMLElement>) => {
        if (!tweenComponent) return;

        const { value } = e.target as HTMLInputElement;
        const duration = parseFloat(value);

        editTween({ duration: duration * 1000 });

        // Sync Actions duration with the TweenComponent duration
        handleUpdateActionsDuration(duration);
      },
      [tweenComponent, editTween, handleUpdateActionsDuration],
    );

    const handleTweenChangeAutoStart = useCallback(
      (e: React.ChangeEvent<HTMLElement>) => {
        const { checked } = e.target as HTMLInputElement;
        editTween({ playing: checked });
      },
      [editTween],
    );

    const handleTweenChangeLoop = useCallback(
      (e: React.ChangeEvent<HTMLElement>) => {
        if (!tweenSequenceComponent) return;

        const { checked } = e.target as HTMLInputElement;
        addTweenSequence(sdk, entity);
        setTweenSequenceComponentValue({
          ...tweenSequenceComponent,
          loop: checked ? TweenLoop.TL_YOYO : undefined,
        });
      },
      [sdk, entity, tweenSequenceComponent, setTweenSequenceComponentValue],
    );

    const duration = tweenComponent?.duration ?? 0;
    const isPlaying = tweenComponent?.playing ?? false;
    const isLooping = tweenSequenceComponent?.loop === TweenLoop.TL_YOYO;

    return (
      <>
        <Block>
          <RangeField
            step="0.1"
            label={isHorizontal ? t('Distance') : t('Height')}
            value={distance}
            onChange={handleTweenChangeDistance}
          />
        </Block>
        <Block>
          <RangeField
            step="1"
            label={t('Duration')}
            value={duration / 1000}
            onChange={handleTweenChangeDuration}
          />
        </Block>
        <Block>
          <CheckboxField
            label={t('Auto Start')}
            checked={isPlaying}
            onChange={handleTweenChangeAutoStart}
          />
          <CheckboxField
            label={t('Loop')}
            checked={isLooping}
            onChange={handleTweenChangeLoop}
          />
        </Block>
      </>
    );
  }),
);

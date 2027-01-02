import React, { useCallback, useMemo, useState } from 'react';
import {
  TweenType,
  InterpolationType,
  type ActionPayload,
  type ActionType,
} from '@dcl/asset-packs';
import { t } from '../../../../lib/i18n';
import { recursiveCheck } from '../../../../lib/utils/deep-equal';
import { Block } from '../../../Block';
import { Dropdown, TextField, RangeField, InfoTooltip, CheckboxField } from '../../../ui';
import { isValidTween } from './utils';
import type { Props } from './types';

const TweenMapOption: Record<string, string> = {
  [TweenType.MOVE_ITEM]: t('Move Item'),
  [TweenType.ROTATE_ITEM]: t('Rotate Item'),
  [TweenType.SCALE_ITEM]: t('Scale Item'),
  [TweenType.KEEP_ROTATING_ITEM]: t('Keep Rotating Item'),
};

const InterpolationMapOption: Record<string, string> = {
  [InterpolationType.LINEAR]: t('Linear'),
  [InterpolationType.EASEINQUAD]: t('Ease in Quad'),
  [InterpolationType.EASEOUTQUAD]: t('Ease out Quad'),
  [InterpolationType.EASEQUAD]: t('Ease Quad'),
  [InterpolationType.EASEINSINE]: t('Ease in Sine'),
  [InterpolationType.EASEOUTSINE]: t('Ease out Sine'),
  [InterpolationType.EASESINE]: t('Ease in/out Sine'),
  [InterpolationType.EASEINEXPO]: t('Ease in Expo'),
  [InterpolationType.EASEOUTEXPO]: t('Ease out Expo'),
  [InterpolationType.EASEEXPO]: t('Ease in/out Expo'),
  [InterpolationType.EASEINELASTIC]: t('Ease in Elastic'),
  [InterpolationType.EASEOUTELASTIC]: t('Ease out Elastic'),
  [InterpolationType.EASEELASTIC]: t('Ease in/out Elastic'),
  [InterpolationType.EASEINBOUNCE]: t('Ease in Bounce'),
  [InterpolationType.EASEOUTEBOUNCE]: t('Ease out Bounce'),
  [InterpolationType.EASEBOUNCE]: t('Ease in/out Bounce'),
};

function parseDuration(value: string | number): string {
  const duration = Number(value);
  return duration > 0 ? duration.toFixed(2) : duration.toString();
}

const TweenAction: React.FC<Props> = ({ tween: tweenProp, onUpdateTween }: Props) => {
  const [tween, setTween] = useState(tweenProp);

  const handleUpdate = useCallback(
    (_tween: Partial<ActionPayload<ActionType.START_TWEEN>>) => {
      setTween(_tween);
      if (!recursiveCheck(_tween, tweenProp, 2) || !isValidTween(_tween)) return;
      onUpdateTween(_tween);
    },
    [setTween, tweenProp, onUpdateTween],
  );

  const handleChangeType = useCallback(
    ({ target: { value } }: React.ChangeEvent<HTMLSelectElement>) => {
      handleUpdate({ ...tween, type: value });
    },
    [tween, handleUpdate],
  );

  const handleChangeEndPosition = useCallback(
    (e: React.ChangeEvent<HTMLElement>, axis: string) => {
      const { value } = e.target as HTMLInputElement;
      handleUpdate({ ...tween, end: { ...tween.end, [axis]: value } });
    },
    [tween, handleUpdate],
  );

  const handleBlurEndPosition = useCallback(
    (e: React.ChangeEvent<HTMLElement>, axis: string) => {
      const { value } = e.target as HTMLInputElement;
      const validValue = isNaN(parseFloat(value)) ? parseFloat('0') : parseFloat(value);
      handleUpdate({ ...tween, end: { ...tween.end, [axis]: validValue } });
    },
    [tween, handleUpdate],
  );

  const handleChangeDirection = useCallback(
    (e: React.ChangeEvent<HTMLElement>, axis: string) => {
      const { value } = e.target as HTMLInputElement;
      handleUpdate({ ...tween, direction: { ...tween.direction, [axis]: value } });
    },
    [tween, handleUpdate],
  );

  const handleBlurDirection = useCallback(
    (e: React.ChangeEvent<HTMLElement>, axis: string) => {
      const { value } = e.target as HTMLInputElement;
      const validValue = isNaN(parseFloat(value)) ? parseFloat('0') : parseFloat(value);
      handleUpdate({ ...tween, direction: { ...tween.direction, [axis]: validValue } });
    },
    [tween, handleUpdate],
  );

  const handleChangeSpeed = useCallback(
    (e: React.ChangeEvent<HTMLElement>) => {
      const { value } = e.target as HTMLInputElement;
      const validValue = isNaN(parseFloat(value)) ? parseFloat('0') : parseFloat(value);
      handleUpdate({ ...tween, speed: validValue });
    },
    [tween, handleUpdate],
  );

  const handleChangeRelative = useCallback(
    (e: React.ChangeEvent<HTMLElement>) => {
      const { checked } = e.target as HTMLInputElement;
      handleUpdate({ ...tween, relative: checked });
    },
    [tween, handleUpdate],
  );

  const handleChangeInterpolationType = useCallback(
    ({ target: { value } }: React.ChangeEvent<HTMLSelectElement>) => {
      handleUpdate({ ...tween, interpolationType: value });
    },
    [tween, handleUpdate],
  );

  const isValidDuration = useCallback((value: string) => {
    return !isNaN(parseInt(value.toString())) && parseFloat(value.toString()) > 0;
  }, []);

  const handleChangeDurationRange = useCallback(
    (e: React.ChangeEvent<HTMLElement>) => {
      const { value } = e.target as HTMLInputElement;

      if (isValidDuration(value)) {
        handleUpdate({ ...tween, duration: parseDuration(value) });
      }
    },
    [tween, handleUpdate, isValidDuration],
  );

  const renderTweenInfo = useMemo(
    () => (
      <InfoTooltip
        text={t(
          "Use the tween type to change the item's position, scale, or rotation over a period of time.",
        )}
        link="https://docs.decentraland.org/creator/scene-editor/interactivity/smart-items-advanced#moving-rotating-or-scaling"
      />
    ),
    [],
  );

  const renderRelativeInfo = useMemo(
    () => (
      <InfoTooltip
        text={t(
          "Relative tweens modify an item's position, scale, or rotation in relation to its current state, while absolute tweens fix them relative to the world.",
        )}
      />
    ),
    [],
  );

  const rendeCurveTypeInfo = useMemo(
    () => (
      <InfoTooltip
        text={t(
          'Tweens can follow different Curve Types that affect the rate of change over time.',
        )}
      />
    ),
    [],
  );

  const renderDurationInfo = useMemo(
    () => (
      <InfoTooltip
        text={t('The duration sets how long the whole movement should take in seconds.')}
      />
    ),
    [],
  );

  const getLabel = useCallback(() => {
    switch (tween.type) {
      case TweenType.ROTATE_ITEM:
        return t('End Rotation');
      case TweenType.SCALE_ITEM:
        return t('End Scale');
      case TweenType.KEEP_ROTATING_ITEM:
        return t('Direction');
      default:
        return t('End Position');
    }
  }, [tween.type]);

  const isKeepRotating = tween.type === TweenType.KEEP_ROTATING_ITEM;

  return (
    <div className="TweenActionContainer">
      <div className="row">
        <Dropdown
          label={
            <>
              {t('Select Tween')} {renderTweenInfo}
            </>
          }
          placeholder={t('Select a Tween Type')}
          options={[
            ...Object.values(TweenType).map(tweenType => ({
              label: TweenMapOption[tweenType],
              value: tweenType,
            })),
          ]}
          value={tween.type}
          onChange={handleChangeType}
        />
      </div>
      {isKeepRotating ? (
        <>
          <Block label={getLabel()}>
            <TextField
              leftLabel="X"
              type="number"
              value={tween.direction?.x ?? 0}
              error={isNaN(parseFloat(tween.direction?.x?.toString() ?? '0'))}
              onChange={e => handleChangeDirection(e, 'x')}
              onBlur={e => handleBlurDirection(e, 'x')}
              autoSelect
            />
            <TextField
              leftLabel="Y"
              type="number"
              value={tween.direction?.y ?? 0}
              error={isNaN(parseFloat(tween.direction?.y?.toString() ?? '0'))}
              onChange={e => handleChangeDirection(e, 'y')}
              onBlur={e => handleBlurDirection(e, 'y')}
              autoSelect
            />
            <TextField
              leftLabel="Z"
              type="number"
              value={tween.direction?.z ?? 0}
              error={isNaN(parseFloat(tween.direction?.z?.toString() ?? '0'))}
              onChange={e => handleChangeDirection(e, 'z')}
              onBlur={e => handleBlurDirection(e, 'z')}
              autoSelect
            />
          </Block>
          <div className="row">
            <TextField
              label={t('Speed')}
              type="number"
              value={tween.speed ?? 1}
              onChange={handleChangeSpeed}
              onBlur={handleChangeSpeed}
              autoSelect
            />
          </div>
        </>
      ) : (
        <>
          <Block label={getLabel()}>
            <TextField
              leftLabel="X"
              type="number"
              value={tween.end.x}
              error={isNaN(parseFloat(tween.end.x))}
              onChange={e => handleChangeEndPosition(e, 'x')}
              onBlur={e => handleBlurEndPosition(e, 'x')}
              autoSelect
            />
            <TextField
              leftLabel="Y"
              type="number"
              value={tween.end.y}
              error={isNaN(parseFloat(tween.end.y))}
              onChange={e => handleChangeEndPosition(e, 'y')}
              onBlur={e => handleBlurEndPosition(e, 'y')}
              autoSelect
            />
            <TextField
              leftLabel="Z"
              type="number"
              value={tween.end.z}
              error={isNaN(parseFloat(tween.end.z))}
              onChange={e => handleChangeEndPosition(e, 'z')}
              onBlur={e => handleBlurEndPosition(e, 'z')}
              autoSelect
            />
          </Block>
          <div className="row">
            <CheckboxField
              checked={tween.relative}
              label={
                <>
                  {t('Relative')} {renderRelativeInfo}
                </>
              }
              onChange={handleChangeRelative}
            />
          </div>
          <div className="row">
            <Dropdown
              label={
                <>
                  {t('Curve Type')} {rendeCurveTypeInfo}
                </>
              }
              placeholder={t('Select a Curve Type')}
              options={[
                ...Object.values(InterpolationType).map(interpolationType => ({
                  label: InterpolationMapOption[interpolationType],
                  value: interpolationType,
                })),
              ]}
              value={tween.interpolationType}
              onChange={handleChangeInterpolationType}
            />
          </div>
          <div className="row">
            <RangeField
              label={
                <>
                  {t('Duration')} {renderDurationInfo}
                </>
              }
              value={tween.duration}
              onChange={handleChangeDurationRange}
              isValidValue={isValidDuration}
              step={0.25}
            />
          </div>
        </>
      )}
    </div>
  );
};

export default React.memo(TweenAction);

import React, { useCallback, useMemo } from 'react';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';
import type { PBAnimationState, PBAnimator } from '@dcl/ecs';

import { withSdk } from '../../../hoc/withSdk';
import { useHasComponent } from '../../../hooks/sdk/useHasComponent';
import { getComponentValue, useComponentValue } from '../../../hooks/sdk/useComponentValue';
import { analytics, Event } from '../../../lib/logic/analytics';
import { getAssetByModel } from '../../../lib/logic/catalog';
import { CoreComponents } from '../../../lib/sdk/components';
import { Block } from '../../Block';
import { Container } from '../../Container';
import { TextField, CheckboxField, RangeField, InfoTooltip } from '../../ui';
import { fromNumber, toNumber, isValidSpeed, isValidWeight, getShownStates } from './utils';
import { useAnimations } from './useAnimations';
import type { Props } from './types';

type ChangeEvt = React.ChangeEvent<HTMLInputElement>;

export default withSdk<Props>(({ sdk, entity: entityId, initialOpen = true }) => {
  const { Animator, GltfContainer } = sdk.components;

  const hasAnimator = useHasComponent(entityId, Animator);
  const [componentValue, setComponentValue] = useComponentValue<PBAnimator>(entityId, Animator);
  const [gltfValue] = useComponentValue(entityId, GltfContainer);
  const animations = useAnimations(entityId, gltfValue?.src);
  // Only shown, and written with the first edit: to add or correct the Animator when the item is
  // selected would be an edit.
  const states = useMemo(
    () => getShownStates(hasAnimator ? componentValue.states : null, animations),
    [hasAnimator, componentValue, animations],
  );

  const handleRemove = useCallback(async () => {
    sdk.operations.removeComponent(entityId, Animator);
    await sdk.operations.dispatch();
    const gltfContainer = getComponentValue(entityId, GltfContainer);
    const asset = getAssetByModel(gltfContainer.src);
    analytics.track(Event.REMOVE_COMPONENT, {
      componentName: CoreComponents.ANIMATOR,
      itemId: asset?.id,
      itemPath: gltfContainer.src,
    });
  }, []);

  const handleStateChange = useCallback(
    (newValue: Partial<PBAnimationState>, idx: number) => {
      if (!Animator.has(entityId)) sdk.operations.addComponent(entityId, Animator.componentId);
      setComponentValue({ states: states.with(idx, { ...states[idx], ...newValue }) });
    },
    [sdk, entityId, Animator, states, setComponentValue],
  );

  if (!states.length) return null;

  return (
    <Container
      label={t('Animator')}
      className={cx('Animator')}
      initialOpen={initialOpen}
      rightContent={
        <InfoTooltip
          text={t(
            'The weight value of all active animations in an entity should add up to 100 at all times. If it adds up to less than 100, the weighted average will be using the default position of the armature for the remaining part of the calculation',
          )}
          link="https://docs.decentraland.org/creator/scenes-sdk7/3d-content-essentials/3d-model-animations"
          type="help"
        />
      }
      component={Animator}
      entity={entityId}
      onRemoveContainer={hasAnimator ? handleRemove : undefined}
    >
      {states.map(($, idx) => (
        <React.Fragment key={idx}>
          <Block label={t('Clip')}>
            <TextField
              autoSelect
              type="text"
              disabled
              value={$.clip}
            />
          </Block>
          <Block label={t('Playing')}>
            <CheckboxField
              label={t('Start playing')}
              checked={!!$.playing}
              onChange={e => handleStateChange({ playing: !!e.target.checked }, idx)}
            />
            <CheckboxField
              label={t('Loop')}
              checked={!!$.loop}
              onChange={e => handleStateChange({ loop: !!e.target.checked }, idx)}
            />
          </Block>
          <Block label={t('Weight')}>
            <RangeField
              onChange={(e: ChangeEvt) =>
                handleStateChange({ weight: Number(e.target.value) }, idx)
              }
              value={$.weight ?? 1}
              isValidValue={isValidWeight}
              step={0.01}
              min={0}
              max={1}
            />
          </Block>
          <Block label={t('Speed')}>
            <RangeField
              max={200}
              onChange={(e: ChangeEvt) =>
                handleStateChange({ speed: toNumber(e.target.value) }, idx)
              }
              value={fromNumber($.speed ?? 1)}
              isValidValue={isValidSpeed}
            />
          </Block>
          <Block label={t('Should reset')}>
            <CheckboxField
              checked={!!$.shouldReset}
              onChange={e => handleStateChange({ shouldReset: !!e.target.checked }, idx)}
            />
          </Block>
        </React.Fragment>
      ))}
    </Container>
  );
});

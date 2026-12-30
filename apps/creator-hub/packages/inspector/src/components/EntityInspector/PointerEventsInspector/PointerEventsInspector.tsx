import React, { useCallback, useEffect } from 'react';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';
import type { PBPointerEvents_Entry, PBPointerEvents, PBPointerEvents_Info } from '@dcl/ecs';

import { withSdk } from '../../../hoc/withSdk';
import { useHasComponent } from '../../../hooks/sdk/useHasComponent';
import { getComponentValue, useComponentValue } from '../../../hooks/sdk/useComponentValue';
import { analytics, Event } from '../../../lib/logic/analytics';
import { getAssetByModel } from '../../../lib/logic/catalog';
import { CoreComponents } from '../../../lib/sdk/components';
import { Block } from '../../Block';
import { Container } from '../../Container';
import { TextField, CheckboxField, RangeField, Dropdown, InfoTooltip } from '../../ui';
import { useArrayState } from '../../../hooks/useArrayState';
import { AddButton } from '../AddButton';
import {
  DEFAULTS,
  INPUT_ACTIONS,
  POINTER_EVENTS_TYPES,
  getDefaultPointerEvent,
  mapValueToInputAction,
  mapValueToPointerEvent,
} from './utils';
import type { Props } from './types';

type ChangeEvt = React.ChangeEvent<HTMLInputElement>;

export default withSdk<Props>(({ sdk, entity: entityId, initialOpen = true }) => {
  const { PointerEvents, GltfContainer } = sdk.components;

  const hasPointerEvents = useHasComponent(entityId, PointerEvents);
  const [componentValue, setComponentValue, isComponentEqual] = useComponentValue<PBPointerEvents>(
    entityId,
    PointerEvents,
  );

  const [pointerEvents, addPointerEvent, updatePointerEvents, removePointerEvent] =
    useArrayState<PBPointerEvents_Entry>(
      componentValue === null ? [] : componentValue.pointerEvents,
    );

  useEffect(() => {
    if (isComponentEqual({ pointerEvents })) return;
    setComponentValue({ pointerEvents });
  }, [pointerEvents]);

  const handleRemoveComponent = useCallback(async () => {
    sdk.operations.removeComponent(entityId, PointerEvents);
    await sdk.operations.dispatch();
    const gltfContainer = getComponentValue(entityId, GltfContainer);
    const asset = getAssetByModel(gltfContainer.src);
    analytics.track(Event.REMOVE_COMPONENT, {
      componentName: CoreComponents.POINTER_EVENTS,
      itemId: asset?.id,
      itemPath: gltfContainer.src,
    });
  }, []);

  const handleStateChange = useCallback(
    (newValue: Partial<PBPointerEvents_Entry>, idx: number) => {
      updatePointerEvents(idx, { ...pointerEvents[idx], ...newValue });
    },
    [pointerEvents, updatePointerEvents],
  );

  const handleEventInfoChange = useCallback(
    (newValue: Partial<PBPointerEvents_Info>, idx: number) => {
      handleStateChange({ eventInfo: { ...pointerEvents[idx].eventInfo, ...newValue } }, idx);
    },
    [pointerEvents, updatePointerEvents],
  );

  const handleAdd = useCallback(() => {
    addPointerEvent(getDefaultPointerEvent());
  }, []);

  const handleRemove = useCallback((idx: number) => {
    removePointerEvent(idx);
  }, []);

  if (!hasPointerEvents) return null;

  return (
    <Container
      label={t('Pointer Events')}
      className={cx('PointerEvents')}
      initialOpen={initialOpen}
      rightContent={
        <InfoTooltip
          text={t(
            'Configure the hints shown to players when they hover the cursor over the item. Change the text, the button, the max distance, etc',
          )}
          link="https://docs.decentraland.org/creator/scenes-sdk7/interactivity/button-events/click-events"
          type="help"
        />
      }
      component={PointerEvents}
      entity={entityId}
      onRemoveContainer={handleRemoveComponent}
    >
      {pointerEvents.map(($, idx) => (
        <React.Fragment key={idx}>
          <Block label={t('Type')}>
            <Dropdown
              options={POINTER_EVENTS_TYPES}
              value={$.eventType ?? DEFAULTS.eventType}
              onChange={e =>
                handleStateChange({ eventType: mapValueToPointerEvent(e.target.value) }, idx)
              }
            />
          </Block>
          <Block label={t('Button##a key or mouse button')}>
            <Dropdown
              options={INPUT_ACTIONS}
              value={$.eventInfo?.button ?? DEFAULTS.eventInfo.button}
              onChange={e =>
                handleEventInfoChange({ button: mapValueToInputAction(e.target.value) }, idx)
              }
            />
          </Block>
          <Block label={t('Hover text')}>
            <TextField
              type="text"
              value={$.eventInfo?.hoverText ?? DEFAULTS.eventInfo.hoverText}
              onChange={e => handleEventInfoChange({ hoverText: e.target.value }, idx)}
              autoSelect
            />
          </Block>
          <Block label={t('Max distance')}>
            <RangeField
              onChange={(e: ChangeEvt) =>
                handleEventInfoChange({ maxDistance: Number(e.target.value) }, idx)
              }
              value={$.eventInfo?.maxDistance ?? DEFAULTS.eventInfo.maxDistance}
              step={0.01}
            />
          </Block>
          <Block label={t('Show feedback')}>
            <CheckboxField
              checked={$.eventInfo?.showFeedback ?? DEFAULTS.eventInfo.showFeedback}
              onChange={e => handleEventInfoChange({ showFeedback: !!e.target.checked }, idx)}
            />
          </Block>
          <Block label={t('Show highlight')}>
            <CheckboxField
              checked={$.eventInfo?.showHighlight ?? DEFAULTS.eventInfo.showHighlight}
              onChange={e => handleEventInfoChange({ showHighlight: !!e.target.checked }, idx)}
            />
          </Block>
          <AddButton onClick={() => handleRemove(idx)}>{t('Remove Pointer Event')}</AddButton>
        </React.Fragment>
      ))}
      <AddButton onClick={handleAdd}>{t('Add Pointer Event')}</AddButton>
    </Container>
  );
});

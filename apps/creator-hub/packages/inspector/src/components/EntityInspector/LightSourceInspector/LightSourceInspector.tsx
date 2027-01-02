import { useCallback } from 'react';
import { t } from '../../../lib/i18n';
import { withSdk } from '../../../hoc/withSdk';
import { useAllEntitiesHaveComponent } from '../../../hooks/sdk/useHasComponent';
import { useMultiComponentInput } from '../../../hooks/sdk/useComponentInput';
import { useAssetOptions } from '../../../hooks/useAssetOptions';
import { analytics, Event } from '../../../lib/logic/analytics';
import { getAssetByModel } from '../../../lib/logic/catalog';
import { CoreComponents } from '../../../lib/sdk/components';
import { Block } from '../../Block';
import { Container } from '../../Container';
import { CheckboxField, Dropdown, RangeField, InfoTooltip } from '../../ui';
import { ColorField } from '../../ui/ColorField';
import { FileUploadField } from '../../ui';
import { ACCEPTED_FILE_TYPES } from '../../ui/FileUploadField/types';
import type { Props } from './types';
import { LightKind, LIGHT_TYPE_OPTIONS } from './types';
import { fromComponent, toComponent, isValidInput } from './utils';

export default withSdk<Props>(({ sdk, entities, initialOpen = true }) => {
  const { LightSource, GltfContainer } = sdk.components;

  const imageOptions = useAssetOptions(ACCEPTED_FILE_TYPES['image']);
  const allEntitiesHaveLightSource = useAllEntitiesHaveComponent(entities, LightSource);
  const { getInputProps } = useMultiComponentInput(
    entities,
    LightSource,
    fromComponent,
    toComponent,
    { validateInput: isValidInput },
  );

  const handleRemove = useCallback(async () => {
    for (const entity of entities) {
      sdk.operations.removeComponent(entity, LightSource);
    }
    await sdk.operations.dispatch();

    // GltfContainer may not exist on all entities with LightSource
    const gltfContainer = GltfContainer.getOrNull(entities[0]);
    const asset = gltfContainer ? getAssetByModel(gltfContainer.src) : undefined;
    analytics.track(Event.REMOVE_COMPONENT, {
      componentName: CoreComponents.LIGHT_SOURCE,
      itemId: asset?.id,
      itemPath: gltfContainer?.src,
    });
  }, [sdk, entities, LightSource, GltfContainer]);

  if (!allEntitiesHaveLightSource) return null;

  const type = getInputProps('type');
  const active = getInputProps('active', e => e.target.checked);
  const shadow = getInputProps('shadow', e => e.target.checked);
  const isSpot = type.value === LightKind.SPOT;

  return (
    <Container
      label={t('Light Source')}
      className="LightSource"
      initialOpen={initialOpen}
      rightContent={
        <InfoTooltip
          text={t(
            'Use lights to illuminate your scene beyond the default environmental light. See SDK7 Lights docs.',
          )}
          link="https://docs.decentraland.org/creator/scenes-sdk7/3d-content-essentials/lights"
          type="help"
        />
      }
      component={LightSource}
      entity={entities}
      onRemoveContainer={handleRemove}
    >
      <Block>
        <Dropdown
          label={t('Type')}
          options={LIGHT_TYPE_OPTIONS}
          {...type}
        />
      </Block>
      <Block label={t('Active')}>
        <CheckboxField
          checked={!!active.value}
          {...active}
        />
      </Block>
      <Block label={t('Color')}>
        <ColorField {...getInputProps('color')} />
      </Block>
      <Block label={t('Intensity')}>
        <RangeField
          min={0}
          max={300000}
          step={1}
          {...getInputProps('intensity')}
        />
      </Block>
      {isSpot && (
        <Block label={t('Cast Shadows')}>
          <CheckboxField
            checked={!!shadow.value}
            {...shadow}
          />
        </Block>
      )}
      <Block label={t('Shadow mask texture')}>
        <FileUploadField
          label={t('Path')}
          accept={ACCEPTED_FILE_TYPES['image']}
          options={imageOptions}
          {...getInputProps('shadowMaskSrc')}
        />
      </Block>
      <Block label={t('Range (optional)')}>
        <RangeField
          min={-1}
          max={1000}
          step={1}
          {...getInputProps('range')}
        />
      </Block>

      {isSpot && (
        <Container
          label={t('Spotlight')}
          border
          initialOpen={false}
        >
          <Block label={t('Inner angle')}>
            <RangeField
              min={0}
              max={180}
              step={1}
              {...(getInputProps as any)('spot.innerAngle')}
            />
          </Block>
          <Block label={t('Outer angle')}>
            <RangeField
              min={0}
              max={180}
              step={1}
              {...(getInputProps as any)('spot.outerAngle')}
            />
          </Block>
        </Container>
      )}
    </Container>
  );
});

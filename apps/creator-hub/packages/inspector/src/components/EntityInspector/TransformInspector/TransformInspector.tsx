import { useCallback } from 'react';

import { t } from '../../../lib/i18n';
import {
  isValidNumericInput,
  useComponentInput,
  useMultiComponentInput,
} from '../../../hooks/sdk/useComponentInput';
import { useHasComponent } from '../../../hooks/sdk/useHasComponent';
import { withSdk } from '../../../hoc/withSdk';

import { Block } from '../../Block';
import { Container } from '../../Container';
import { TextField, InfoTooltip, Label } from '../../ui';
import { isTop } from '../../../lib/sdk/stage';
import { getValue } from '../../../lib/logic/get-set-value';
import { fromTransform, toTransform, fromTransformConfig, preserveRotationInput } from './utils';
import { useTransformPreview } from './useTransformPreview';
import type { Props } from './types';
import { Link, type Props as LinkProps } from './Link';
import './TransformInspector.css';

export default withSdk<Props>(({ sdk, entities, initialOpen = true }) => {
  const { Transform, TransformConfig } = sdk.components;
  const entity = entities.find(entity => Transform.has(entity)) || entities[0];

  // Where the top of an open level stands is each copy's own, and not part of it.
  const isPlacedByCopies = isTop(sdk.engine, entity);

  const hasTransform = useHasComponent(entity, Transform);
  const transform = Transform.getOrNull(entity) ?? undefined;
  const config = TransformConfig.getOrNull(entity) ?? undefined;
  const { getInputProps: getStoredInputProps } = useMultiComponentInput(
    entities,
    Transform,
    fromTransform,
    toTransform(transform, config),
    { validateInput: isValidNumericInput, tolerance: 4, preserveInput: preserveRotationInput },
  );
  // Must stay below the input hook: its effects release the preview only after
  // the committed value has reached the inputs.
  const { preview, clearPreview } = useTransformPreview(entities);
  const getInputProps = useCallback(
    (path: Parameters<typeof getStoredInputProps>[0]) => {
      const props = getStoredInputProps(path);
      const live = preview ? getValue(preview, path) : undefined;
      return {
        ...props,
        value: live !== undefined ? String(live) : props.value,
        onFocus: (event: React.FocusEvent<HTMLElement>) => {
          clearPreview();
          props.onFocus?.(event);
        },
      };
    },
    [getStoredInputProps, preview, clearPreview],
  );
  const { getInputProps: getConfigProps } = useComponentInput(
    entity,
    TransformConfig,
    fromTransformConfig,
    fromTransformConfig,
  );

  const _getConfigProps: LinkProps['getInputProps'] = (path, getter) => {
    const props = (getConfigProps as LinkProps['getInputProps'])(path, getter);
    return {
      ...props,
      onChange: event => {
        // An item can lack it, and to add it when the item is selected would be an edit.
        if (!TransformConfig.has(entity)) {
          sdk.operations.addComponent(entity, TransformConfig.componentId);
        }
        props.onChange?.(event);
      },
    };
  };

  if (!hasTransform) return null;

  return (
    <Container
      label={t('Transform')}
      className="Transform"
      initialOpen={initialOpen}
      component={Transform}
      entity={entities}
      rightContent={
        <InfoTooltip
          text={t(
            'Transform defines the position, rotation, and scale of an entity in 3D space. Every entity has a Transform component that determines where and how it appears in the scene.',
          )}
          link="https://docs.decentraland.org/creator/scenes-sdk7/3d-content-essentials/entity-positioning#code-essentials"
          type="help"
        />
      }
    >
      <Block>
        <Label text={t('Position')} />
        <TextField
          leftLabel="X"
          type="number"
          {...getInputProps('position.x')}
          autoSelect
          disabled={isPlacedByCopies}
        />
        <TextField
          leftLabel="Y"
          type="number"
          {...getInputProps('position.y')}
          autoSelect
          disabled={isPlacedByCopies}
        />
        <TextField
          leftLabel="Z"
          type="number"
          {...getInputProps('position.z')}
          autoSelect
          disabled={isPlacedByCopies}
        />
      </Block>
      <Block>
        <Label text={t('Rotation')} />
        <TextField
          leftLabel="X"
          type="number"
          {...getInputProps('rotation.x')}
          autoSelect
          disabled={isPlacedByCopies}
        />
        <TextField
          leftLabel="Y"
          type="number"
          {...getInputProps('rotation.y')}
          autoSelect
          disabled={isPlacedByCopies}
        />
        <TextField
          leftLabel="Z"
          type="number"
          {...getInputProps('rotation.z')}
          autoSelect
          disabled={isPlacedByCopies}
        />
      </Block>
      <Block>
        <Block className="scale-container">
          <Label text={t('Scale')} />
          <Link
            field="porportionalScaling"
            getInputProps={_getConfigProps}
          />
        </Block>
        <TextField
          leftLabel="X"
          type="number"
          {...getInputProps('scale.x')}
          debounceTime={config?.porportionalScaling ? 150 : 0}
          autoSelect
        />
        <TextField
          leftLabel="Y"
          type="number"
          {...getInputProps('scale.y')}
          debounceTime={config?.porportionalScaling ? 150 : 0}
          autoSelect
        />
        <TextField
          leftLabel="Z"
          type="number"
          {...getInputProps('scale.z')}
          debounceTime={config?.porportionalScaling ? 150 : 0}
          autoSelect
        />
      </Block>
    </Container>
  );
});

import { useCallback } from 'react';

import { t } from '../../../lib/i18n';
import { withSdk } from '../../../hoc/withSdk';
import { useAllEntitiesHaveComponent } from '../../../hooks/sdk/useHasComponent';
import { useMultiComponentInput } from '../../../hooks/sdk/useComponentInput';
import { analytics, Event } from '../../../lib/logic/analytics';
import { CoreComponents } from '../../../lib/sdk/components';
import { Block } from '../../Block';
import { Container } from '../../Container';
import { TextField, CheckboxField, ColorField, Dropdown, TextArea, InfoTooltip } from '../../ui';
import { fromTextShape, toTextShape, isValidInput, TEXT_ALIGN_MODES, FONTS } from './utils';
import type { Props } from './types';
import './TextShapeInspector.css';

export default withSdk<Props>(({ sdk, entities, initialOpen = true }) => {
  const { TextShape } = sdk.components;

  const allEntitiesHaveTextShape = useAllEntitiesHaveComponent(entities, TextShape);
  const { getInputProps } = useMultiComponentInput(
    entities,
    TextShape,
    fromTextShape,
    toTextShape,
    { validateInput: isValidInput },
  );

  const handleRemove = useCallback(async () => {
    for (const entity of entities) {
      sdk.operations.removeComponent(entity, TextShape);
    }
    await sdk.operations.dispatch();
    analytics.track(Event.REMOVE_COMPONENT, {
      componentName: CoreComponents.TEXT_SHAPE,
    });
  }, [sdk, entities, TextShape]);

  if (!allEntitiesHaveTextShape) return null;

  const fontAutoSize = getInputProps('fontAutoSize', e => e.target.checked);
  const textWrapping = getInputProps('textWrapping', e => e.target.checked);

  return (
    <Container
      label={t('TextShape')}
      className="TextShape"
      initialOpen={initialOpen}
      rightContent={
        <InfoTooltip
          text={t('Display text in the 3D space')}
          link="https://docs.decentraland.org/creator/scenes-sdk7/3d-content-essentials/text"
          type="help"
        />
      }
      component={TextShape}
      entity={entities}
      onRemoveContainer={handleRemove}
    >
      <Block>
        <TextArea
          label={t('Text')}
          {...getInputProps('text')}
        />
      </Block>
      <Block>
        <ColorField
          label={t('Text Color')}
          {...getInputProps('textColor')}
        />
      </Block>
      <Block className="font-row">
        <Dropdown
          label={t('Font')}
          options={FONTS}
          {...getInputProps('font')}
        />
        <TextField
          label={t('Font Size')}
          autoSelect
          type="number"
          {...getInputProps('fontSize')}
        />
        <CheckboxField
          label={
            <>
              {t('Font Auto-Size')}{' '}
              <InfoTooltip
                text={t('Ignores Font Size and scales the text to fit inside the Size box.')}
                type="help"
              />
            </>
          }
          {...fontAutoSize}
          checked={!!fontAutoSize.value}
        />
      </Block>
      <Block label={t('Text Align')}>
        <Dropdown
          options={TEXT_ALIGN_MODES}
          {...getInputProps('textAlign')}
        />
      </Block>
      <Block label={t('Padding')}>
        <TextField
          autoSelect
          leftLabel="↑"
          type="number"
          {...getInputProps('paddingTop')}
        />
        <TextField
          autoSelect
          leftLabel="→"
          type="number"
          {...getInputProps('paddingRight')}
        />
        <TextField
          autoSelect
          leftLabel="↓"
          type="number"
          {...getInputProps('paddingBottom')}
        />
        <TextField
          autoSelect
          leftLabel="←"
          type="number"
          {...getInputProps('paddingLeft')}
        />
      </Block>
      <Block label={t('Line')}>
        <TextField
          autoSelect
          leftLabel={t('Spacing')}
          type="number"
          {...getInputProps('lineSpacing')}
        />
      </Block>
      <Block>
        <CheckboxField
          label={
            <>
              {t('Text Wrapping')}{' '}
              <InfoTooltip
                text={t(
                  'Breaks the text into new lines when it reaches the width set in Size. When off, the text stays on a single line.',
                )}
                type="help"
              />
            </>
          }
          {...textWrapping}
          checked={!!textWrapping.value}
        />
      </Block>
      <Block
        label={
          <>
            {t('Size')}{' '}
            <InfoTooltip
              text={t(
                'Width and height of the text area, in meters. Text Wrapping and Font Auto-Size fit the text into this box, and alignment and padding are relative to it.',
              )}
              type="help"
            />
          </>
        }
      >
        <TextField
          autoSelect
          leftLabel="W"
          type="number"
          {...getInputProps('width')}
        />
        <TextField
          autoSelect
          leftLabel="H"
          type="number"
          {...getInputProps('height')}
        />
      </Block>
      <Block>
        <TextField
          autoSelect
          label={t('Outline Width')}
          type="number"
          {...getInputProps('outlineWidth')}
        />
      </Block>
      <Block>
        <ColorField
          label={t('Outline color')}
          {...getInputProps('outlineColor')}
        />
      </Block>
    </Container>
  );
});

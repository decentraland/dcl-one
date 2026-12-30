import { useCallback } from 'react';

import { t } from '../../../lib/i18n';
import { useHasComponent } from '../../../hooks/sdk/useHasComponent';
import { useComponentInput } from '../../../hooks/sdk/useComponentInput';
import { Container } from '../../Container';
import { Block } from '../../Block';
import { withSdk } from '../../../hoc/withSdk';
import { ROOT } from '../../../lib/sdk/tree';
import { TextField, InfoTooltip, ColorField } from '../../ui';
import { fromCounterBar, toCounterBar, isValidInput } from './utils';
import { type Props } from './types';

import './CounterBarInspector.css';

export default withSdk<Props>(({ sdk, entity, initialOpen = true }) => {
  const { CounterBar } = sdk.components;

  const { getInputProps } = useComponentInput(entity, CounterBar, fromCounterBar, toCounterBar, {
    validateInput: isValidInput,
  });

  const hasCounterBar = useHasComponent(entity, CounterBar);

  const handleRemove = useCallback(async () => {
    sdk.operations.removeComponent(entity, CounterBar);
    await sdk.operations.dispatch();
  }, [sdk]);

  if (!hasCounterBar || entity === ROOT) {
    return null;
  }

  return (
    <Container
      label={t('CounterBar')}
      className="CounterBarInspector"
      rightContent={
        <InfoTooltip
          text={t(
            'Counter tracks numerical values that change based on player actions. Use it for conditional logic and to trigger actions when reaching certain values.',
          )}
          link="https://docs.decentraland.org/creator/scene-editor/interactivity/states-and-conditions#counter"
          type="help"
        />
      }
      initialOpen={initialOpen}
      component={CounterBar}
      entity={entity}
      onRemoveContainer={handleRemove}
    >
      <TextField
        autoSelect
        label={t('Max Value')}
        type="number"
        {...getInputProps('maxValue')}
      />
      <Block>
        <ColorField
          label={t('Primary Color')}
          {...getInputProps('primaryColor')}
        />
      </Block>
      <Block>
        <ColorField
          label={t('Secondary Color')}
          {...getInputProps('secondaryColor')}
        />
      </Block>
    </Container>
  );
});

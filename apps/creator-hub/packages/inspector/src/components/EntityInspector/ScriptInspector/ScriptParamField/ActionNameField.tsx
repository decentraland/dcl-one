import React from 'react';
import type { Entity } from '@dcl/ecs';

import { useSdk } from '../../../../hooks/sdk/useSdk';
import { Dropdown } from '../../../ui/Dropdown';

type Props = {
  label: React.ReactNode;
  value: string;
  entity: Entity | undefined;
  disabled?: boolean;
  onChange: (action: string) => void;
};

// A stored name that is not one of the entity's actions stays visible and flagged, not dropped.
export function ActionNameField({ label, value, entity, disabled, onChange }: Props) {
  const sdk = useSdk();
  const actions = (entity && sdk?.components.Actions.getOrNull(entity)?.value) || [];
  const names = actions.map(action => action.name);
  const isStale = !!value && !names.includes(value);

  const options = names.map(name => ({ value: name, label: name }));
  if (isStale) options.unshift({ value, label: `${value} (not an action of this item)` });

  return (
    <Dropdown
      label={label}
      placeholder={entity ? 'Select an action' : 'Select an item first'}
      empty="This item has no actions."
      disabled={disabled || !entity}
      options={options}
      value={value}
      error={isStale ? `"${value}" is not one of this item's actions.` : undefined}
      onChange={e => onChange(String(e.target.value))}
    />
  );
}

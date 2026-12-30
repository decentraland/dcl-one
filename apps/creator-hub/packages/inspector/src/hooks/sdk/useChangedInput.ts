import { useCallback, useMemo } from 'react';
import type { Entity } from '@dcl/ecs';

import { toChangedProps } from '../../components/Blueprints/changes';
import { useBlueprints } from '../../components/Blueprints/context';
import { useComponentChanges } from '../../components/Blueprints/useComponentChanges';
import type { NestedKey } from '../../lib/logic/get-set-value';
import { getValue } from '../../lib/logic/get-set-value';
import type { Override } from '../../lib/sdk/blueprints';
import { findCopy, readWithout } from '../../lib/sdk/blueprints';
import type { Component } from '../../lib/sdk/components';
import { isEqual } from '../../lib/sdk/smart-item-updates/merge';
import { useSdk } from './useSdk';

/**
 * Returns the props that mark a field as changed on this copy of a blueprint only. A field shows
 * a value its own way, so it is changed when it would show another one without an override.
 */
export function useChangedInput<ComponentValueType extends object, InputType extends object>(
  entity: Entity,
  component: Component<ComponentValueType>,
  value: ComponentValueType | null,
  toInput: (value: ComponentValueType) => InputType,
): (path: NestedKey<InputType>) => object | undefined {
  const sdk = useSdk();
  const blueprints = useBlueprints();
  const changes = useComponentChanges(entity, component.componentName);
  const key = changes && JSON.stringify(changes);

  const inputs = useMemo(() => {
    const copy = sdk && changes && findCopy(sdk.engine, entity);
    const blueprint = copy && blueprints?.state.blueprints.get(copy.link.blueprint);
    if (!value || !blueprint) return null;
    try {
      const others = changes.overrides.map((override): [Override, InputType | null] => {
        const without = readWithout(sdk.engine, copy, blueprint, override);
        return [override, without && toInput(without as ComponentValueType)];
      });
      return { own: toInput(value), others };
    } catch {
      // A value that the fields can't show has nothing to mark in them.
      return null;
    }
  }, [sdk, entity, blueprints?.state, key, value]);

  return useCallback(
    path => {
      if (!inputs || !changes) return undefined;
      const own = getValue(inputs.own, path);
      const overrides = inputs.others
        .filter(([, other]) => other && !isEqual(getValue(other, path), own))
        .map(([override]) => override);
      return overrides.length ? toChangedProps({ ...changes, overrides }) : undefined;
    },
    [inputs, key],
  );
}

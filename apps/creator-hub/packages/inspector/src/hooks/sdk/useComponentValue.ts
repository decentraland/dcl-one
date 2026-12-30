import type { SetStateAction } from 'react';
import { useCallback, useEffect, useState } from 'react';
import type { DeepReadonly, Entity, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';
import { CrdtMessageType } from '@dcl/ecs';
import { recursiveCheck, deepEqualWithTolerance } from '../../lib/utils/deep-equal';

import type { Component } from '../../lib/sdk/components';
import { useChange } from './useChange';
import { useSdk } from './useSdk';

export function isLastWriteWinComponent<T = unknown>(
  component: Component,
): component is LastWriteWinElementSetComponentDefinition<T> {
  return !!(component as LastWriteWinElementSetComponentDefinition<unknown>).createOrReplace;
}

export const getComponentValue = <T>(entity: Entity, component: Component<T>): DeepReadonly<T> =>
  (isLastWriteWinComponent(component)
    ? component.getOrNull(entity) || component.schema.create()
    : component.get(entity)) as DeepReadonly<T>;

export const useComponentValue = <ComponentValueType>(
  entity: Entity,
  component: Component<ComponentValueType>,
  normalizeForComparison?: (value: ComponentValueType) => ComponentValueType,
  tolerance: number = 2, // floating-point tolerance for numeric comparisons (default: 2 decimal places)
) => {
  const [{ value, isEdit }, setState] = useState(() => ({
    value: getComponentValue(entity, component) as ComponentValueType,
    isEdit: false,
  }));
  const update = useCallback((next: SetStateAction<ComponentValueType>, isEdit: boolean) => {
    setState(prev => {
      const value = next instanceof Function ? next(prev.value) : next;
      return Object.is(value, prev.value) ? prev : { value, isEdit };
    });
  }, []);
  const setValue = useCallback(
    (next: SetStateAction<ComponentValueType>) => update(next, true),
    [update],
  );
  const sdk = useSdk();
  // sync entity changed
  useEffect(() => {
    update(getComponentValue(entity, component) as ComponentValueType, false);
  }, [entity]);

  // sync state -> engine
  useEffect(() => {
    // Only edits are written. A value read from the engine can already be out of date here: when
    // the scene loads between the first render and this effect, writing it back would replace the
    // loaded component with an empty one (and, for the Scene component, reset scene.json).
    if (!isEdit || value === null || isComponentEqual(value)) return;
    if (isLastWriteWinComponent(component) && sdk) {
      sdk.operations.updateValue(component, entity, value!);
      void sdk.operations.dispatch();
    } else {
      // TODO: handle update for GrowOnlyValueSetComponentDefinition
    }
  }, [value]);

  // sync engine -> state
  useChange(
    event => {
      if (
        entity === event.entity &&
        component.componentId === event.component?.componentId &&
        !!event.value
      ) {
        if (event.operation === CrdtMessageType.PUT_COMPONENT) {
          update(event.value, false);
        } else {
          // TODO: handle update for GrowOnlyValueSetComponentDefinition
        }
      }
    },
    [entity, component],
  );

  function isComponentEqual(val: ComponentValueType) {
    const currentValue = getComponentValue(entity, component);

    if (normalizeForComparison) {
      const normalizedCurrent = normalizeForComparison(currentValue as ComponentValueType);
      const normalizedVal = normalizeForComparison(val);
      return deepEqualWithTolerance(normalizedCurrent, normalizedVal, tolerance);
    }

    // fallback to original comparison
    return !recursiveCheck(currentValue, val, tolerance);
  }

  return [value, setValue, isComponentEqual] as const;
};

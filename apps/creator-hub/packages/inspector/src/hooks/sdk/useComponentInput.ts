import type { InputHTMLAttributes } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Entity } from '@dcl/ecs';
import { CrdtMessageType } from '@dcl/ecs';
import { intersection, partitionByFrequency } from '../../lib/utils/array';
import { recursiveCheck as hasDiff } from '../../lib/utils/deep-equal';
import type { NestedKey } from '../../lib/logic/get-set-value';
import { getValue, setValue } from '../../lib/logic/get-set-value';
import type { Component } from '../../lib/sdk/components';
import { MIXED_VALUE } from '../../components/ui/utils';
import { getComponentValue, isLastWriteWinComponent, useComponentValue } from './useComponentValue';
import { useSdk } from './useSdk';
import { useChange } from './useChange';

type Input = {
  [key: string]:
    | boolean
    | string
    | string[]
    | any[]
    | Record<string, boolean | string | string[] | any[] | Input>;
};

export function isValidNumericInput(input: Input[keyof Input]): boolean {
  if (typeof input === 'object') {
    return Object.values(input).every(value => isValidNumericInput(value));
  }
  if (typeof input === 'boolean') {
    return !!input;
  }
  if (typeof input === 'number') {
    return !isNaN(input);
  }
  return input.length > 0 && !isNaN(Number(input));
}

export type UseComponentInputOptions<ComponentValueType, InputType extends Input> = {
  validateInput?: (input: InputType) => boolean;
  deps?: unknown[];
  tolerance?: number;
  /** Return preserved input if semantically equivalent, or null to re-derive from component value. */
  preserveInput?: (componentValue: ComponentValueType, currentInput: InputType) => InputType | null;
};

export const useComponentInput = <ComponentValueType extends object, InputType extends Input>(
  entity: Entity,
  component: Component<ComponentValueType>,
  fromComponentValueToInput: (componentValue: ComponentValueType) => InputType,
  fromInputToComponentValue: (input: InputType) => ComponentValueType,
  {
    validateInput = () => true,
    deps = [],
    tolerance = 2,
    preserveInput,
  }: UseComponentInputOptions<ComponentValueType, InputType> = {},
) => {
  const normalizeForComparison = useCallback(
    (value: ComponentValueType): ComponentValueType => {
      try {
        const inputForm = fromComponentValueToInput(value);
        return fromInputToComponentValue(inputForm);
      } catch (error) {
        console.warn('Failed to normalize component value for comparison:', error);
        return value;
      }
    },
    [fromComponentValueToInput, fromInputToComponentValue],
  );

  const [componentValue, setComponentValue, isEqual] = useComponentValue<ComponentValueType>(
    entity,
    component,
    normalizeForComparison,
    tolerance,
  );
  const [input, setInput] = useState<InputType | null>(
    componentValue === null ? null : fromComponentValueToInput(componentValue),
  );
  const [focusedOn, setFocusedOn] = useState<string | null>(null);
  const skipSyncRef = useRef(false);
  const inputRef = useRef(input);
  const [isValid, setIsValid] = useState(true);

  const updateInputs = useCallback((value: InputType | null, skipSync = false) => {
    skipSyncRef.current = skipSync;
    inputRef.current = value;
    setInput(value);
  }, []);

  const handleUpdate =
    (
      path: NestedKey<InputType>,
      getter: (event: React.ChangeEvent<HTMLInputElement>) => any = e => e.target.value,
    ) =>
    (event: React.ChangeEvent<HTMLInputElement>) => {
      if (input === null) return;
      const newInputs = setValue(input, path, getter(event));
      updateInputs(newInputs);
    };

  const handleFocus = useCallback(
    (path: NestedKey<InputType>) => () => {
      setFocusedOn(path);
    },
    [],
  );

  const handleBlur = useCallback(() => {
    if (componentValue === null) return;
    setFocusedOn(null);
    const currentInput = inputRef.current;
    if (currentInput && preserveInput) {
      const preserved = preserveInput(componentValue, currentInput);
      if (preserved) {
        updateInputs(preserved);
        return;
      }
    }
    updateInputs(fromComponentValueToInput(componentValue));
  }, [componentValue, preserveInput, fromComponentValueToInput, updateInputs]);

  const validate = useCallback(
    (input: InputType | null): input is InputType => input !== null && validateInput(input),
    [input, ...deps],
  );

  useEffect(() => {
    if (skipSyncRef.current) return;
    if (validate(input)) {
      const newComponentValue = { ...componentValue, ...fromInputToComponentValue(input) };
      if (isEqual(newComponentValue)) return;

      setComponentValue(newComponentValue);
    }
  }, [input]);

  useEffect(() => {
    if (componentValue === null) return;

    const currentInput = inputRef.current;
    if (currentInput && preserveInput) {
      const preserved = preserveInput(componentValue, currentInput);
      if (preserved) {
        if (focusedOn) {
          const current = getValue(currentInput, focusedOn);
          updateInputs(setValue(preserved, focusedOn, current) as InputType, true);
        } else {
          updateInputs(preserved, true);
        }
        return;
      }
    }

    let newInputs = fromComponentValueToInput(componentValue) as any;
    if (focusedOn) {
      const current = getValue(currentInput, focusedOn);
      newInputs = setValue(newInputs, focusedOn, current);
    }
    updateInputs(newInputs, true);
  }, [componentValue, ...deps]);

  useEffect(() => {
    setIsValid(validate(input));
  }, [input, ...deps]);

  const getProps = useCallback(
    (
      path: NestedKey<InputType>,
      getter?: (event: React.ChangeEvent<HTMLInputElement>) => any,
    ): Pick<InputHTMLAttributes<HTMLElement>, 'value' | 'onChange' | 'onFocus' | 'onBlur'> => {
      const rawValue = getValue(input, path) || '';
      const displayValue = Array.isArray(rawValue) ? rawValue : rawValue.toString();

      return {
        value: displayValue,
        onChange: handleUpdate(path, getter),
        onFocus: handleFocus(path),
        onBlur: handleBlur,
      };
    },
    [handleUpdate, handleFocus, handleBlur, input],
  );

  return { getInputProps: getProps, isValid };
};

const mergeValues = (values: any[]): any => {
  if (values.every(val => Array.isArray(val))) {
    return intersection(values);
  }

  if (!values.every(val => val && typeof val === 'object')) {
    return values.every(val => val === values[0]) ? values[0] : MIXED_VALUE;
  }

  const allKeys = [...new Set(values.flatMap(Object.keys))];

  const result: any = {};

  for (const key of allKeys) {
    const valuesForKey = values.map(obj => obj[key]);
    result[key] = mergeValues(valuesForKey);
  }

  return result;
};

export const mergeComponentValues = <ComponentValueType extends object, InputType extends Input>(
  values: ComponentValueType[],
  fromComponentValueToInput: (componentValue: ComponentValueType) => InputType,
): InputType => {
  const inputs = values.map(fromComponentValueToInput);

  const firstInput = inputs[0];

  const result = {} as InputType;

  for (const key in firstInput) {
    const valuesForKey = inputs.map(input => input[key]);
    result[key] = mergeValues(valuesForKey);
  }

  return result;
};

const getEntityAndComponentValue = <ComponentValueType extends object>(
  entities: Entity[],
  component: Component<ComponentValueType>,
): [Entity, ComponentValueType][] => {
  return entities.map(entity => [
    entity,
    getComponentValue(entity, component) as ComponentValueType,
  ]);
};

export const useMultiComponentInput = <ComponentValueType extends object, InputType extends Input>(
  entities: Entity[],
  component: Component<ComponentValueType>,
  fromComponentValueToInput: (componentValue: ComponentValueType) => InputType,
  fromInputToComponentValue: (input: InputType) => ComponentValueType,
  {
    validateInput = () => true,
    deps = [],
    tolerance = 2,
    preserveInput,
  }: UseComponentInputOptions<ComponentValueType, InputType> = {},
) => {
  if (entities.length === 1) {
    return useComponentInput(
      entities[0],
      component,
      fromComponentValueToInput,
      fromInputToComponentValue,
      {
        validateInput,
        deps,
        tolerance,
        preserveInput,
      },
    );
  }
  const sdk = useSdk();

  const initialEntityValues = getEntityAndComponentValue(entities, component);
  const initialMergedValue = useMemo(
    () =>
      mergeComponentValues(
        initialEntityValues.map(([_, component]) => component),
        fromComponentValueToInput,
      ),
    [...deps],
  );

  const [value, setMergeValue] = useState(initialMergedValue);
  const [isValid, setIsValid] = useState(true);
  const [isFocused, setIsFocused] = useState(false);

  const handleUpdate = useCallback(
    (
      path: NestedKey<InputType>,
      getter: (event: React.ChangeEvent<HTMLInputElement>) => any = e => e.target.value,
    ) =>
      (event: React.ChangeEvent<HTMLInputElement>) => {
        if (!value) return;

        const newValue = setValue(value, path, getter(event));
        if (!hasDiff(value, newValue, 2)) return;

        if (!isLastWriteWinComponent(component) || !sdk) {
          setMergeValue(newValue);
          return;
        }

        const entityUpdates = getEntityAndComponentValue(entities, component).map(
          ([entity, componentValue]) => {
            const updatedInput = setValue(
              fromComponentValueToInput(componentValue as any),
              path,
              getter(event),
            );
            const newComponentValue = fromInputToComponentValue(updatedInput);
            return {
              entity,
              value: newComponentValue,
              isValid: validateInput(updatedInput),
            };
          },
        );

        const allUpdatesValid = entityUpdates.every(({ isValid }) => isValid);

        if (allUpdatesValid) {
          entityUpdates.forEach(({ entity, value }) => {
            sdk.operations.updateValue(component, entity, value);
          });
          void sdk.operations.dispatch();
        }

        setMergeValue(newValue);
        setIsValid(allUpdatesValid);
      },
    [
      value,
      sdk,
      component,
      entities,
      fromInputToComponentValue,
      fromComponentValueToInput,
      validateInput,
    ],
  );

  useChange(
    event => {
      const isRelevantUpdate =
        entities.includes(event.entity) &&
        component.componentId === event.component?.componentId &&
        event.value &&
        event.operation === CrdtMessageType.PUT_COMPONENT;

      if (!isRelevantUpdate) return;

      const updatedEntityValues = getEntityAndComponentValue(entities, component);
      const newMergedValue = mergeComponentValues(
        updatedEntityValues.map(([_, component]) => component),
        fromComponentValueToInput,
      );

      if (!hasDiff(value, newMergedValue, 2) || isFocused) return;

      setMergeValue(newMergedValue);
    },
    [entities, component, fromComponentValueToInput, value, isFocused, ...deps],
  );

  useEffect(() => {
    if (value) {
      setIsValid(validateInput(value));
    }
  }, [value, validateInput, ...deps]);

  const getInputProps = useCallback(
    (
      path: NestedKey<InputType>,
      getter?: (event: React.ChangeEvent<HTMLInputElement>) => any,
    ): Pick<InputHTMLAttributes<HTMLElement>, 'value' | 'onChange' | 'onFocus' | 'onBlur'> => {
      const rawValue = getValue(value, path) || '';
      const displayValue = Array.isArray(rawValue) ? rawValue : rawValue.toString();

      return {
        value: displayValue,
        onChange: handleUpdate(path, getter),
        onFocus: () => setIsFocused(true),
        onBlur: () => setIsFocused(false),
      };
    },
    [value, handleUpdate],
  );

  return { getInputProps, isValid };
};

export type ListItem<T> = {
  value: T;
  isPartial: boolean;
  inputProps: Pick<
    InputHTMLAttributes<HTMLElement>,
    'value' | 'onChange' | 'onFocus' | 'onBlur'
  > & {
    disabled: boolean;
  };
};

export type ListInputResult<ComponentValueType extends object, ItemType extends string> = {
  items: ListItem<ItemType>[];
  commonItems: ItemType[];
  partialItems: ItemType[];
  entityValuesMap: Map<Entity, ComponentValueType>;
  addItem: (item: ItemType) => void;
  removeItem: (item: ItemType) => void;
  isValid: boolean;
  isFocused: boolean;
};

const getEntityAndListComponentValue = <ComponentValueType extends object>(
  entities: Entity[],
  component: Component<ComponentValueType>,
): Map<Entity, ComponentValueType> => {
  const map = new Map<Entity, ComponentValueType>();
  entities.forEach(ent => {
    const value = getComponentValue(ent, component);
    if (value) map.set(ent, value as ComponentValueType);
  });
  return map;
};

const mergeListValues = <ComponentValueType extends object, ItemType extends string>(
  entityValuesMap: Map<Entity, ComponentValueType>,
  getItems: (componentValue: ComponentValueType) => ItemType[],
  entityCount: number,
): { commonItems: ItemType[]; partialItems: ItemType[] } => {
  const itemArrays = Array.from(entityValuesMap.values()).map(v => getItems(v));
  const { common, partial } = partitionByFrequency(itemArrays, entityCount);
  return {
    commonItems: common as ItemType[],
    partialItems: partial as ItemType[],
  };
};

/**
 * List-based component values across one or more entities, where items can be added or removed.
 * Single entity: all items editable. Multiple: common items (in ALL) editable, partial items (in SOME) disabled.
 */
export const useComponentListInput = <ComponentValueType extends object, ItemType extends string>(
  entities: Entity[],
  component: Component<ComponentValueType>,
  getItems: (componentValue: ComponentValueType) => ItemType[],
  setItems: (items: ItemType[], currentValue: ComponentValueType) => ComponentValueType,
  validateItems: (items: ItemType[]) => boolean = () => true,
  deps: unknown[] = [],
): ListInputResult<ComponentValueType, ItemType> => {
  const sdk = useSdk();
  const isSingleEntity = entities.length === 1;

  const entitiesSet = useMemo(() => new Set(entities), [entities]);

  const initialEntityValuesMap = getEntityAndListComponentValue(entities, component);

  const initialMergedValues = useMemo(() => {
    if (isSingleEntity) {
      const singleValue = initialEntityValuesMap.get(entities[0]);
      return {
        commonItems: singleValue ? getItems(singleValue) : ([] as ItemType[]),
        partialItems: [] as ItemType[],
      };
    }
    return mergeListValues(initialEntityValuesMap, getItems, entities.length);
  }, [...deps]);

  const [value, setValue] = useState(initialMergedValues);
  const [entityValuesMap, setEntityValuesMap] =
    useState<Map<Entity, ComponentValueType>>(initialEntityValuesMap);
  const [isValid, setIsValid] = useState(true);
  const [isFocused, setIsFocused] = useState(false);

  const [localItems, setLocalItems] = useState<ItemType[]>(value.commonItems);

  const commonItemsIndexMap = useMemo(() => {
    const map = new Map<ItemType, number>();
    value.commonItems.forEach((item, index) => {
      map.set(item, index);
    });
    return map;
  }, [value.commonItems]);

  const localItemsRef = useRef(localItems);
  const commonItemsIndexMapRef = useRef(commonItemsIndexMap);

  useEffect(() => {
    localItemsRef.current = localItems;
  }, [localItems]);

  useEffect(() => {
    commonItemsIndexMapRef.current = commonItemsIndexMap;
  }, [commonItemsIndexMap]);

  const handleItemChange = useCallback(
    (index: number) => (event: React.ChangeEvent<HTMLInputElement>) => {
      const currentLocalItems = localItemsRef.current;
      const newItemValue = event.target.value as ItemType;

      if (currentLocalItems[index] === newItemValue) return;

      const newLocalItems = [...currentLocalItems];
      newLocalItems[index] = newItemValue;

      if (!isLastWriteWinComponent(component) || !sdk) {
        setLocalItems(newLocalItems);
        return;
      }

      const allUpdatesValid = validateItems(newLocalItems);

      if (allUpdatesValid) {
        const currentEntityValues = getEntityAndListComponentValue(entities, component);
        const currentIndexMap = commonItemsIndexMapRef.current;

        entities.forEach(entity => {
          const currentValue = currentEntityValues.get(entity) as ComponentValueType | undefined;
          if (!currentValue) return;

          const currentItems = getItems(currentValue);

          const newItems = isSingleEntity
            ? newLocalItems
            : currentItems.map(oldItem => {
                const commonIndex = currentIndexMap.get(oldItem);
                if (commonIndex !== undefined && newLocalItems[commonIndex] !== undefined) {
                  return newLocalItems[commonIndex];
                }
                return oldItem;
              });

          const newComponentValue = setItems(
            newItems as ItemType[],
            currentValue as ComponentValueType,
          );
          sdk.operations.updateValue(component as any, entity, newComponentValue);
        });
        void sdk.operations.dispatch();
      }

      setLocalItems(newLocalItems);
      setIsValid(allUpdatesValid);
    },
    [component, sdk, entities, isSingleEntity, getItems, setItems, validateItems],
  );

  const handleBlur = useCallback(() => {
    setIsFocused(false);
  }, []);

  const handleFocus = useCallback(() => {
    setIsFocused(true);
  }, []);

  useChange(
    event => {
      const isRelevantUpdate =
        entitiesSet.has(event.entity) &&
        component.componentId === event.component?.componentId &&
        event.value &&
        event.operation === CrdtMessageType.PUT_COMPONENT;

      if (!isRelevantUpdate) return;

      const updatedEntityValuesMap = getEntityAndListComponentValue(entities, component);

      const newMergedValues = isSingleEntity
        ? {
            commonItems: updatedEntityValuesMap.get(entities[0])
              ? getItems(updatedEntityValuesMap.get(entities[0])!)
              : ([] as ItemType[]),
            partialItems: [] as ItemType[],
          }
        : mergeListValues(updatedEntityValuesMap, getItems, entities.length);

      setEntityValuesMap(updatedEntityValuesMap);

      const hasItemsChanged =
        hasDiff(newMergedValues.commonItems, value.commonItems, 2) ||
        hasDiff(newMergedValues.partialItems, value.partialItems, 2);

      if (!hasItemsChanged) return;

      setValue(newMergedValues);

      if (!isFocused) {
        setLocalItems(newMergedValues.commonItems);
      }
    },
    [entities, entitiesSet, component, isSingleEntity, getItems, value, isFocused, ...deps],
  );

  useEffect(() => {
    setIsValid(validateItems(localItems));
  }, [localItems, validateItems, ...deps]);

  const addItem = useCallback(
    (newItem: ItemType) => {
      if (!sdk) return;

      const currentEntityValues = getEntityAndListComponentValue(entities, component);

      entities.forEach(entity => {
        const currentValue = currentEntityValues.get(entity);
        if (!currentValue) return;

        const currentItems = getItems(currentValue);
        const newItems = [...currentItems, newItem];
        const newValue = setItems(newItems, currentValue);
        sdk.operations.updateValue(component as any, entity, newValue);
      });
      void sdk.operations.dispatch();
    },
    [entities, getItems, setItems, component, sdk],
  );

  const removeItem = useCallback(
    (itemToRemove: ItemType) => {
      if (!sdk) return;

      const currentEntityValues = getEntityAndListComponentValue(entities, component);

      entities.forEach(entity => {
        const currentValue = currentEntityValues.get(entity);
        if (!currentValue) return;

        const currentItems = getItems(currentValue);
        const newItems = currentItems.filter(item => item !== itemToRemove);

        if (newItems.length !== currentItems.length) {
          const newValue = setItems(newItems, currentValue);
          sdk.operations.updateValue(component as any, entity, newValue);
        }
      });
      void sdk.operations.dispatch();
    },
    [entities, getItems, setItems, component, sdk],
  );

  const items: ListItem<ItemType>[] = useMemo(() => {
    const result: ListItem<ItemType>[] = [];

    localItems.forEach((item, index) => {
      result.push({
        value: item,
        isPartial: false,
        inputProps: {
          value: item,
          onChange: handleItemChange(index),
          onFocus: handleFocus,
          onBlur: handleBlur,
          disabled: false,
        },
      });
    });

    value.partialItems.forEach(item => {
      result.push({
        value: item,
        isPartial: true,
        inputProps: {
          value: item,
          onChange: undefined,
          onFocus: undefined,
          onBlur: undefined,
          disabled: true,
        },
      });
    });

    return result;
  }, [localItems, value.partialItems, handleItemChange, handleFocus, handleBlur]);

  return {
    items,
    commonItems: localItems,
    partialItems: value.partialItems,
    entityValuesMap,
    addItem,
    removeItem,
    isValid,
    isFocused,
  };
};

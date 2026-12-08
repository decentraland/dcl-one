import { ComponentType } from '@dcl/ecs';
import type { ComponentOperation } from '../component-operations';

/**
 * Billboard is not applied in the inspector, so entities keep their Transform rotation for editing.
 */
export const putBillboardComponent: ComponentOperation = (entity, component) => {
  if (component.componentType === ComponentType.LastWriteWinElementSet) {
    // Do nothing - don't apply billboard mode in the inspector
  }
};

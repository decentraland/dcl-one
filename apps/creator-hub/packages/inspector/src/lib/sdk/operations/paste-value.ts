import type { Entity, IEngine, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';

import { CoreComponents } from '../components/types';
import addComponent from './add-component';
import { syncPlatformTween } from './platform-tween';
import updateValue from './update-value';

/**
 * Writes values that were copied from a component of another entity. The entity gets the component
 * when it has none: a panel can show without it.
 */
export function pasteValue(engine: IEngine) {
  return function pasteValue<T>(
    component: LastWriteWinElementSetComponentDefinition<T>,
    entity: Entity,
    value: Partial<T>,
  ) {
    if (component.has(entity)) updateValue(engine)(component, entity, value);
    else addComponent(engine)(entity, component.componentId, value);
    // The Tween of a platform holds the place of the platform that it was copied from.
    if (component.componentName === CoreComponents.TWEEN) syncPlatformTween(engine, entity);
  };
}

export default pasteValue;

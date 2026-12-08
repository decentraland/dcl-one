import type {
  Entity,
  IEngine,
  LastWriteWinElementSetComponentDefinition,
  TransformType,
} from '@dcl/ecs';
import { CoreComponents } from '../components/types';
import { syncAreaWithScale } from './area-size';

export function updateValue(engine: IEngine) {
  return function updateValue<T = unknown>(
    component: LastWriteWinElementSetComponentDefinition<T>,
    entity: Entity,
    data: Partial<T>,
  ) {
    const value = component.getMutableOrNull(entity);
    if (value === null) return;
    for (const key in data) {
      (value as any)[key] = data[key];
    }
    // Mirror every scale change into `area`: the runtime sizes these regions from `area` alone.
    // Runs before the dispatch, so scale and area share one undo step.
    if (component.componentName === CoreComponents.TRANSFORM) {
      const scale = (data as Partial<TransformType>).scale;
      if (scale) {
        syncAreaWithScale(engine, entity, scale);
      }
    }
  };
}

export default updateValue;

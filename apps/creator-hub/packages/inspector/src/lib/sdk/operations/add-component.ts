import type { Entity, IEngine, Vector3Type } from '@dcl/ecs';
import { COMPONENTS_WITH_ID, getNextId } from '@dcl/asset-packs';
import { isLastWriteWinComponent } from '../../../hooks/sdk/useComponentValue';
import { CoreComponents } from '../components/types';
import { PLAYER } from '../tree';
import { DEFAULT_BODY_SHAPE, getBaseOutfitUrns } from '../../logic/wearables';
import { getEntityScale, isAreaComponent } from './area-size';

/** Initial value of a new component where schema defaults alone are unusable; Reset returns to it. */
export function getInitialValue(
  componentName: string,
  entity?: Entity,
): Record<string, unknown> | undefined {
  switch (componentName) {
    case CoreComponents.AVATAR_SHAPE:
      // On the Player, fields left unset keep each visitor's own look.
      if (entity === PLAYER) return { id: '', wearables: [], emotes: [] };
      // Explorers leave most empty slots empty, so a new NPC starts in the base outfit.
      return {
        id: '',
        name: 'NPC',
        bodyShape: DEFAULT_BODY_SHAPE,
        wearables: getBaseOutfitUrns(DEFAULT_BODY_SHAPE),
        emotes: [],
      };
    case CoreComponents.INPUT_MODIFIER:
      return { mode: { $case: 'standard', standard: {} } };
    case CoreComponents.AVATAR_MODIFIER_AREA:
      return { modifiers: [0], excludeIds: [] };
    case CoreComponents.CAMERA_MODE_AREA:
      return { mode: 0 };
    case CoreComponents.TEXT_SHAPE:
      return { font: 0, text: '' };
    default:
      return undefined;
  }
}

export function addComponent(engine: IEngine) {
  return function addComponent(entity: Entity, componentId: number, value?: any) {
    const component = engine.getComponent(componentId);
    if (isLastWriteWinComponent<{ id?: number; area?: Vector3Type }>(component)) {
      component.create(entity, value ?? getInitialValue(component.componentName, entity));
      if (COMPONENTS_WITH_ID.includes(component.componentName)) {
        const value = component.getMutable(entity);
        value.id = getNextId(engine as any);
      }
      // Area components start with the entity's scale as their region (the runtime ignores scale).
      if (isAreaComponent(component.componentName)) {
        const mutable = component.getMutable(entity);
        if (!mutable.area) {
          mutable.area = getEntityScale(engine, entity);
        }
      }
    } else {
      throw new Error('Cannot add component: it must be an LWW component');
    }
  };
}

export default addComponent;

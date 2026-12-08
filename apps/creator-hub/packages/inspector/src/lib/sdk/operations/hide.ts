import type { IEngine, Entity } from '@dcl/ecs';
import { getComponentEntityTree, Transform as TransformEngine } from '@dcl/ecs';
import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { addComponent as createAddComponent } from './add-component';
import { removeComponent as createRemoveComponent } from './remove-component';

export function hide(engine: IEngine) {
  return function hide(entity: Entity, value: boolean): void {
    const addComponent = createAddComponent(engine);
    const removeComponent = createRemoveComponent(engine);
    const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
    const Hide = engine.getComponent(EditorComponentNames.Hide) as EditorComponents['Hide'];

    const tree = Array.from(getComponentEntityTree(engine, entity, Transform));
    for (const node of tree) {
      if (value) {
        // A node may already carry Hide (a hidden child, then its parent); addComponent would throw, so skip it.
        if (!Hide.has(node)) addComponent(node, Hide.componentId, { value: true });
      } else {
        removeComponent(node, Hide);
      }
    }
  };
}

export default hide;

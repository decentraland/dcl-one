import type { Entity } from '@dcl/ecs';

import type { EditorComponents } from '../../../../sdk/components';
import { EditorComponentNames } from '../../../../sdk/components';
import { createEngineContext } from '../engine';
import { selectSceneEntity } from './select-scene-entity';

describe('selecting the scene when it loads', () => {
  it('should not wait for an update, which can be the first click of the creator', () => {
    const { engine } = createEngineContext();
    const Selection = engine.getComponent(
      EditorComponentNames.Selection,
    ) as EditorComponents['Selection'];
    Selection.create(512 as Entity, { gizmo: 0 });
    selectSceneEntity(engine);
    expect([...engine.getEntitiesWith(Selection)].map(([entity]) => entity)).toEqual([
      engine.RootEntity,
    ]);
  });
});

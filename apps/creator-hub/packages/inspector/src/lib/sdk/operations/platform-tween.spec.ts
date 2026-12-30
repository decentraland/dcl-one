import type { Entity } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createInspectorEngine } from '../inspector-engine';
import { createOperations } from './index';

const VERTICAL = 'Vertical Platform';
const HORIZONTAL = 'Horizontal Platform';

describe('when a smart platform is placed somewhere else', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let operations: ReturnType<typeof createOperations>;
  let platform: Entity;

  const getMove = () => {
    const mode = inspector.components.Tween.get(platform).mode;
    return mode?.$case === 'move' ? mode.move : undefined;
  };
  const addPlatform = (componentName: string, fieldType = 'core::Tween') => {
    const { components } = inspector;
    platform = operations.addChild(0 as Entity, 'Platform');
    const start = { x: 1, y: 0, z: 1 };
    components.Transform.createOrReplace(platform, { position: { ...start }, parent: 0 as Entity });
    components.Config.create(platform, {
      componentName,
      fields: [{ name: 'Tween', type: fieldType }],
    } as never);
    components.Tween.create(platform, {
      duration: 1000,
      easingFunction: 0,
      mode: { $case: 'move', move: { start, end: { x: 5, y: 4, z: 1 } } },
    });
  };

  beforeEach(() => {
    inspector = createInspectorEngine();
    operations = createOperations(inspector.engine);
  });

  afterEach(() => inspector.dispose());

  it.each([
    [VERTICAL, { x: 3, y: 6, z: 7 }],
    [HORIZONTAL, { x: 7, y: 2, z: 7 }],
  ])('should start the Tween of a %s there and keep the distance', (name, end) => {
    addPlatform(name);
    const position = { x: 3, y: 2, z: 7 };
    operations.updateValue(inspector.components.Transform, platform, { position });
    expect(getMove()).toEqual({ start: position, end });
  });

  it('should do so when it gets another parent', async () => {
    addPlatform(VERTICAL);
    const parent = operations.addChild(0 as Entity, 'Parent');
    inspector.components.Transform.createOrReplace(parent, { position: { x: 1, y: 1, z: 1 } });
    operations.setParent(platform, parent);
    expect(inspector.components.Transform.get(platform).position).toEqual({ x: 0, y: -1, z: 0 });
    expect(getMove()).toEqual({ start: { x: 0, y: -1, z: 0 }, end: { x: 0, y: 3, z: 0 } });
  });

  it('should do both in one edit, which one undo takes back', async () => {
    addPlatform(VERTICAL);
    await inspector.engine.update(1);
    const changed: string[] = [];
    inspector.events.on('change', ({ component }) => changed.push(component!.componentName));
    operations.updateValue(inspector.components.Transform, platform, {
      position: { x: 3, y: 2, z: 7 },
    });
    await operations.dispatch();
    expect(changed.sort()).toEqual(['core::Transform', 'core::Tween']);
  });

  it('should leave its Tween alone when it is only turned', async () => {
    addPlatform(VERTICAL);
    inspector.components.Transform.getMutable(platform).position.x = 9;
    operations.updateValue(inspector.components.Transform, platform, {
      rotation: { x: 0, y: 1, z: 0, w: 0 },
    });
    expect(getMove()?.start?.x).toBe(1);
  });

  it('should leave the Tween of any other item alone', () => {
    addPlatform('Door', 'core::PointerEvents');
    operations.updateValue(inspector.components.Transform, platform, {
      position: { x: 3, y: 2, z: 7 },
    });
    expect(getMove()?.start).toEqual({ x: 1, y: 0, z: 1 });
  });
});

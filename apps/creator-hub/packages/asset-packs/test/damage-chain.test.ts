import { describe, it, expect, afterEach } from 'vitest';
import { engine, getComponentEntityTree, Transform } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Vector3 } from '@dcl/sdk/math';
import { createInputSystem, createPointerEventsSystem, createTweenSystem } from '@dcl/ecs';

import { createComponents, getComponents, TriggerType } from '../src/definitions';
import { getExplorerComponents } from '../src/components';
import { getTriggerEvents } from '../src/events';
import { getWorldPosition, getEntityParent } from '../src/helpers';
import { createActionsSystem } from '../src/actions';
import { createTriggersSystem, damageTargets } from '../src/triggers';
import { __register, __clear } from './mocks/script-utils';

createComponents(engine);
const components = getExplorerComponents(engine);
const inputSystem = createInputSystem(engine);
const pointerEventsSystem = createPointerEventsSystem(engine, inputSystem);
const tweenSystem = createTweenSystem(engine);
const actionsSystem = createActionsSystem(engine, pointerEventsSystem, undefined, undefined);
const triggersSystem = createTriggersSystem(engine, components, pointerEventsSystem, tweenSystem);

const HB_PATH = 'assets/asset-packs/health_bar/HealthBar.ts';

function tick(dt = 0.1) {
  // Same order initAssetPacks adds them: actions first (binds action listeners), then triggers
  // (drains the action queue emitted last tick, then inits/binds trigger listeners).
  actionsSystem(dt);
  triggersSystem(dt);
}

function dealDamage(
  from: Entity,
  radius: number,
  hits: number,
  target: 'all' | 'player' | 'non_player',
) {
  const origin = getWorldPosition(from);
  const ownTree = new Set(getComponentEntityTree(engine, from, Transform));
  for (const entity of damageTargets) {
    if (ownTree.has(entity)) continue;
    if (target !== 'all') {
      let root = entity;
      for (let parent = getEntityParent(root); parent; parent = getEntityParent(root))
        root = parent;
      const isPlayer = root === engine.PlayerEntity || root === engine.CameraEntity;
      if (target === 'player' && !isPlayer) continue;
      if (target === 'non_player' && isPlayer) continue;
    }
    if (Vector3.distance(origin, getWorldPosition(entity)) <= Math.max(radius, 0)) {
      for (let i = 0; i < Math.max(hits, 1); i++)
        getTriggerEvents(entity).emit(TriggerType.ON_DAMAGE);
    }
  }
}

afterEach(() => {
  damageTargets.clear();
  __clear();
});

describe('migrated combat: dealer -> Health Bar', () => {
  it('a dealer within range reduces the Health Bar Counter via on_damage -> call_script_method', () => {
    const { Actions, Triggers, Counter } = getComponents(engine);

    const hb = engine.addEntity();
    Transform.create(hb, {
      position: Vector3.create(0, 2.1, 0),
      parent: engine.PlayerEntity as never,
    });
    Counter.create(hb, { id: hb as never, value: 100 } as never);
    Actions.create(hb, {
      id: hb as never,
      value: [
        {
          name: 'Damage',
          type: 'call_script_method',
          jsonPayload: JSON.stringify({ scriptPath: HB_PATH, methodName: 'damage', params: {} }),
        },
      ],
    } as never);
    Triggers.create(hb, {
      value: [{ type: 'on_damage', actions: [{ id: hb as never, name: 'Damage' }] }],
    } as never);

    __register(hb, HB_PATH, {
      damage(amount = 1) {
        const counter = Counter.getMutable(hb);
        counter.value = Math.max(0, counter.value - (amount as number));
      },
    });

    Transform.createOrReplace(engine.PlayerEntity, { position: Vector3.create(0, 0, 0) });
    const dealer = engine.addEntity();
    Transform.create(dealer, { position: Vector3.create(0, 0, 0) });

    tick();
    expect(damageTargets.has(hb)).toBe(true);

    dealDamage(dealer, 5, 15, 'player');

    tick();

    expect(Counter.get(hb).value).toBe(85);
  });

  it('does not reduce a Health Bar out of range', () => {
    const { Actions, Triggers, Counter } = getComponents(engine);

    const hb = engine.addEntity();
    Transform.create(hb, {
      position: Vector3.create(0, 0, 0),
      parent: engine.PlayerEntity as never,
    });
    Counter.create(hb, { id: hb as never, value: 100 } as never);
    Actions.create(hb, {
      id: hb as never,
      value: [
        {
          name: 'Damage',
          type: 'call_script_method',
          jsonPayload: JSON.stringify({ scriptPath: HB_PATH, methodName: 'damage', params: {} }),
        },
      ],
    } as never);
    Triggers.create(hb, {
      value: [{ type: 'on_damage', actions: [{ id: hb as never, name: 'Damage' }] }],
    } as never);
    __register(hb, HB_PATH, {
      damage(amount = 1) {
        const counter = Counter.getMutable(hb);
        counter.value = Math.max(0, counter.value - (amount as number));
      },
    });

    Transform.createOrReplace(engine.PlayerEntity, { position: Vector3.create(100, 0, 100) });
    const dealer = engine.addEntity();
    Transform.create(dealer, { position: Vector3.create(0, 0, 0) });

    tick();
    dealDamage(dealer, 5, 15, 'player');
    tick();

    expect(Counter.get(hb).value).toBe(100);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, Schemas, components, type Entity, type IEngine } from '@dcl/ecs';
import { createComponents, type Actions, type Script, type Triggers } from '../src/definitions';
import { ComponentName, TriggerType } from '../src/enums';
import { getActionEvents, getTriggerEvents } from '../src/events';
import { levelParts } from '../src/levels';
import { startTimeout, startInterval, createTimerSystem } from '../src/timer';

const DOOR = 514;
/** What the loader gives for a copy whose parts are at 900 on, and whose ids are 50 on. */
const copy = {
  toEntity: (part: number) => (part === 599 ? undefined : ((part + 388) as Entity)),
  toId: (id: number) => id + 50,
};

describe('smart items of a level', () => {
  let engine: IEngine;
  let packs: ReturnType<typeof createComponents>;

  beforeEach(() => {
    engine = Engine();
    packs = createComponents(engine);
  });

  const script: Script = {
    value: [
      {
        path: 'src/door.ts',
        priority: 0,
        layout: JSON.stringify({
          params: {
            target: { type: 'entity', value: DOOR },
            speed: { type: 'number', value: 514 },
          },
          actions: [
            { methodName: 'open', params: { by: { type: 'entity' }, count: { type: 'number' } } },
          ],
        }),
      },
    ],
  };
  const actions: Actions = {
    id: 1,
    value: [
      {
        name: 'Open',
        type: 'call_script_method',
        jsonPayload: JSON.stringify({
          scriptPath: 'src/door.ts',
          methodName: 'open',
          params: { by: DOOR, count: DOOR },
        }),
      },
    ],
  };

  it('should give each copy ids of its own and leave the ones of the scene', () => {
    const map = levelParts.read([
      { component: ComponentName.ACTIONS, value: actions },
      { component: ComponentName.SCRIPT, value: script },
    ])(copy);
    expect((map(packs.Actions, actions) as Actions).id).toBe(51);
    const triggers = {
      value: [
        {
          type: TriggerType.ON_SPAWN,
          conditions: [],
          actions: [
            { id: 1, name: 'Open' },
            { id: 7, name: 'Not of the level' },
          ],
        },
      ],
    } as unknown as Triggers;
    const mapped = map(packs.Triggers, triggers) as Triggers;
    expect(mapped.value[0].actions.map(({ id }) => id)).toEqual([51, 7]);
  });

  it('should tell entities from numbers in the inputs of scripts and of their methods', () => {
    const map = levelParts.read([
      { component: ComponentName.ACTIONS, value: actions },
      { component: ComponentName.SCRIPT, value: script },
    ])(copy);
    const { params } = JSON.parse((map(packs.Script, script) as Script).value[0].layout!);
    expect([params.target.value, params.speed.value]).toEqual([902, 514]);
    const [{ jsonPayload }] = (map(packs.Actions, actions) as Actions).value;
    expect(JSON.parse(jsonPayload).params).toEqual({ by: 902, count: 514 });
  });

  it('should map what a core component names, and drop a part that is destroyed', () => {
    const map = levelParts.read([])(copy);
    const Billboard = components.Billboard(engine);
    expect(map(Billboard, { targetEntity: DOOR })).toEqual({ targetEntity: 902 });
    expect(map(Billboard, { targetEntity: 599 })).toEqual({ targetEntity: 0 });
    // The player is no part
    expect(map(Billboard, { targetEntity: 1 })).toEqual({ targetEntity: 1 });
  });

  it('should leave the values of a component of the scene that only looks like one', () => {
    const Own = engine.defineComponent('my::Own', { id: Schemas.Int });
    expect(levelParts.read([])(copy)(Own, { id: 1 })).toEqual({ id: 1 });
  });

  it('should stop the timers of an entity and forget its events', () => {
    const [gone, stays] = [900 as Entity, 901 as Entity];
    const ran = vi.fn();
    for (const entity of [gone, stays]) {
      startTimeout(entity, 'later', 1, () => ran(entity));
      startInterval(entity, 'often', 1, () => ran(entity));
      getActionEvents(entity);
      getTriggerEvents(entity);
    }
    levelParts.forget(gone);
    createTimerSystem()(1.1);
    expect(ran.mock.calls).toEqual([[stays], [stays]]);
    expect(levelParts.isKept(gone)).toBe(false);
    expect(levelParts.isKept(stays)).toBe(true);
  });
});

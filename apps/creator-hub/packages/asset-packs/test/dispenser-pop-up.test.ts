import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputAction, PointerEventType, type Entity } from '@dcl/ecs';
import { fakeSdkEcs, loadScriptEngine, type ScriptEngine } from './script-harness';

const pointer = vi.hoisted(() => ({ press: () => {} }));

vi.mock('@dcl/sdk/ecs', async () => ({
  ...(await fakeSdkEcs()),
  pointerEventsSystem: {
    onPointerDown: (_: unknown, press: () => void) => {
      pointer.press = press;
    },
  },
}));
vi.mock('@dcl/sdk/react-ecs', () => ({
  default: { createElement: vi.fn() },
  ReactEcsRenderer: { addUiRenderer: vi.fn() },
}));
vi.mock('@dcl/asset-packs/dist/helpers', () => import('../src/helpers'));

const dispensers = [
  {
    name: 'Wearable Dispenser',
    load: async () =>
      (await import('../packs/smart_items/assets/wearable_dispenser/ClaimRewardButton'))
        .ClaimRewardButton,
  },
  {
    name: 'Wearable Dispenser 2',
    load: async () =>
      (await import('../packs/smart_items/assets/wearable_dispenser_2/ClaimReward')).ClaimReward,
  },
];

// The SDK hands a press to its click handlers before any regular system runs.
const PRESS_PRIORITY = 100e3 + 1;

// Input timestamps only grow, as in a scene: every test shares the one engine.
let timestamp = 0;

describe.each(dispensers)('$name', ({ load }) => {
  let ecs: ScriptEngine;
  let clicking: boolean;

  function clickSystem() {
    if (!clicking) return;
    clicking = false;
    pointer.press();
  }

  // The size the pop-up is heading to: 1 when it opens, 0 when it closes.
  function popUpSize() {
    for (const [, tween] of ecs.engine.getEntitiesWith(ecs.Tween)) {
      if (tween.mode?.$case === 'scale') return tween.mode.scale.end?.x;
    }
  }

  async function pressE() {
    timestamp += 1;
    ecs.PointerEventsResult.addValue(ecs.engine.RootEntity as Entity, {
      button: InputAction.IA_PRIMARY,
      state: PointerEventType.PET_DOWN,
      hit: undefined,
      timestamp,
      tickNumber: timestamp,
    });
    await ecs.engine.update(1 / 30);
  }

  // As in a scene, the click handler runs in the tick that receives the press.
  async function clickDispenser(startDate: string, endDate: string) {
    const Dispenser = await load();
    const dispenser = ecs.engine.addEntity();
    const button = ecs.engine.addEntity();
    ecs.Transform.create(button, { parent: dispenser });
    ecs.Name.create(button, { value: 'Button' });
    new Dispenser('src', dispenser, 'campaign', 'key', undefined, startDate, endDate).start();
    clicking = true;
    await pressE();
  }

  beforeEach(async () => {
    ecs = await loadScriptEngine();
    clicking = false;
    ecs.engine.addSystem(clickSystem, PRESS_PRIORITY);
  });

  afterEach(async () => {
    ecs.engine.removeSystem(clickSystem);
    ecs.engine.removeSystem('ui-keyboard-input-system');
    for (const [entity] of ecs.engine.getEntitiesWith(ecs.Transform)) {
      ecs.engine.removeEntity(entity);
    }
    await ecs.engine.update(1 / 30);
  });

  describe.each([
    { campaign: 'has not started', startDate: '2999-01-01', endDate: '' },
    { campaign: 'has ended', startDate: '2020-01-01', endDate: '2020-01-31' },
  ])('when the player clicks it and the campaign $campaign', ({ startDate, endDate }) => {
    beforeEach(() => clickDispenser(startDate, endDate));

    it('should keep the pop-up open after the click that opened it', async () => {
      await ecs.engine.update(1 / 30);

      expect(popUpSize()).toBe(1);
    });

    it('should close the pop-up on the next E press', async () => {
      await ecs.engine.update(1 / 30);
      await pressE();

      expect(popUpSize()).toBe(0);
    });
  });
});

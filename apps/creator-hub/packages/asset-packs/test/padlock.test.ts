import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';
import composite from '../packs/smart_items/assets/padlock/composite.json';
import type { PadlockScript } from '../packs/smart_items/assets/padlock/PadlockScript';
import { fakeSdkEcs, loadScriptEngine, type ScriptEngine } from './script-harness';

const onPointerDown = vi.hoisted(() => vi.fn());

vi.mock('@dcl/sdk/ecs', async () => ({
  ...(await fakeSdkEcs()),
  pointerEventsSystem: { onPointerDown },
}));
vi.mock('@dcl/asset-packs/dist/events', () => import('../src/events'));

const COMBINATION = 1234;

describe('Padlock', () => {
  let ecs: ScriptEngine;
  let padlock: PadlockScript;
  let door: Entity;
  let onOpen: ReturnType<typeof vi.fn<() => void>>;

  /** Leaves every wheel on 0 when it scrambles, unless told otherwise. */
  const scrambleTo = (...digits: number[]) => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    for (const digit of digits) random.mockReturnValueOnce(digit / 10 + 0.05);
  };
  const click = (wheel: number) => onPointerDown.mock.calls[wheel][1]();
  const solve = () => {
    for (const [wheel, turns] of [1, 2, 3, 4].entries()) {
      for (let turn = 0; turn < turns; turn++) click(wheel);
    }
  };

  const setUp = async (scrambleAgain?: boolean, scrambleDelay?: number) => {
    onPointerDown.mockClear();
    const { PadlockScript } = await import('../packs/smart_items/assets/padlock/PadlockScript');
    const { getActionEvents } = await import('../src/events');
    const entity = ecs.engine.addEntity();
    ecs.Name.create(entity, { value: 'Padlock' });
    ecs.Transform.create(entity);
    door = ecs.engine.addEntity();
    onOpen = vi.fn<() => void>();
    getActionEvents(door).on('Open', onOpen);
    padlock = new PadlockScript(
      'src',
      entity,
      COMBINATION,
      door,
      'Open',
      scrambleAgain,
      scrambleDelay,
    );
    padlock.start();
  };

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    scrambleTo();
    ecs = await loadScriptEngine();
    await setUp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should run the action of the unlocked item when it is solved', () => {
    solve();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('should stay solved until its delay ends', () => {
    solve();
    padlock.update(2.9);
    solve();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('should scramble after its delay and unlock again', () => {
    solve();
    padlock.update(3);
    solve();
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('should wait as long as it is set to', async () => {
    await setUp(true, 10);
    solve();
    padlock.update(9);
    solve();
    expect(onOpen).toHaveBeenCalledTimes(1);

    padlock.update(1);
    solve();
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('should stay solved when it is set not to scramble again', async () => {
    await setUp(false);
    solve();
    padlock.update(60);
    solve();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('should never scramble to its own combination', () => {
    scrambleTo(1, 2, 3, 4, 1, 2, 3, 3);
    padlock.scramble();
    click(3);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('should have its settings in the order its script takes them', () => {
    const { layout } = composite.components.find(({ name }) => name === 'asset-packs::Script')!
      .data[512].json.value![0];
    expect(Object.keys(JSON.parse(layout).params)).toEqual([
      'combination',
      'unlockedEntity',
      'unlockedAction',
      'scrambleAgain',
      'scrambleDelay',
    ]);
  });
});

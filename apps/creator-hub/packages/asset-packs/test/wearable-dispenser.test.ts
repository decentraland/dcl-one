import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';
import composite from '../packs/smart_items/assets/wearable_dispenser/composite.json';
import { fakeSdkEcs, loadScriptEngine, type ScriptEngine } from './script-harness';

const pointer = vi.hoisted(() => ({ target: -1, press: () => {} }));

vi.mock('@dcl/sdk/ecs', async () => ({
  ...(await fakeSdkEcs()),
  pointerEventsSystem: {
    onPointerDown: ({ entity }: { entity: number }, press: () => void) => {
      pointer.target = entity;
      pointer.press = press;
    },
  },
}));
vi.mock('@dcl/sdk/react-ecs', () => ({
  default: { createElement: vi.fn() },
  ReactEcsRenderer: { addUiRenderer: vi.fn() },
}));
vi.mock('@dcl/asset-packs/dist/helpers', () => import('../src/helpers'));

const component = (name: string) => composite.components.find(c => c.name === name);

describe('Wearable Dispenser', () => {
  let ecs: ScriptEngine;
  let button: Entity;

  beforeEach(async () => {
    ecs = await loadScriptEngine();
    const { ClaimRewardButton } = await import(
      '../packs/smart_items/assets/wearable_dispenser/ClaimRewardButton'
    );
    vi.spyOn(ClaimRewardButton.prototype, 'claim').mockResolvedValue();
    const dispenser = ecs.engine.addEntity();
    button = ecs.engine.addEntity();
    ecs.Transform.create(button, { parent: dispenser });
    ecs.Name.create(button, { value: 'Button' });
    const animator = component('core::Animator')!.data['513']!.json as { states: never[] };
    ecs.Animator.create(button, structuredClone(animator));
    new ClaimRewardButton('src', dispenser, 'campaign', 'key').start();
  });

  describe('when the player presses the button', () => {
    beforeEach(() => pointer.press());

    it('should play the animation and sound of the button', () => {
      expect(pointer.target).toBe(button);
      expect(ecs.Animator.getClip(button, 'Button').playing).toBe(true);
      expect(ecs.AudioSource.get(button)).toMatchObject({
        audioClipUrl: 'src/button-sound.mp3',
        playing: true,
      });
    });
  });

  it('should sync nothing to other players', () => {
    expect(component('core-schema::Sync-Components')).toBeUndefined();
  });
});

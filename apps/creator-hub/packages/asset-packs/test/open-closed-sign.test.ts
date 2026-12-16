import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';
import composite from '../packs/smart_items/assets/open_closed_sign/composite.json';
import type { Sign as SignClass } from '../packs/smart_items/assets/open_closed_sign/Sign';
import { fakeSdkEcs, loadScriptEngine, type ScriptEngine } from './script-harness';

vi.mock('@dcl/sdk/ecs', () => fakeSdkEcs());
vi.mock('@dcl/asset-packs/dist/definitions', () => import('../src/definitions'));

describe('Open/Closed Sign', () => {
  let ecs: ScriptEngine;
  let sign: SignClass;
  let onOpen: ReturnType<typeof vi.fn>;
  let onClose: ReturnType<typeof vi.fn>;
  let sides: Record<'Open' | 'Closed', Entity>;

  const shown = () =>
    Object.entries(sides)
      .filter(([, side]) => ecs.VisibilityComponent.get(side).visible)
      .map(([name]) => name);
  const addSide = (parent: Entity, value: string) => {
    const side = ecs.engine.addEntity();
    ecs.Transform.create(side, { parent });
    ecs.Name.create(side, { value });
    return side;
  };

  beforeEach(async () => {
    ecs = await loadScriptEngine();
    const { Sign } = await import('../packs/smart_items/assets/open_closed_sign/Sign');
    const root = ecs.engine.addEntity();
    sides = { Open: addSide(root, 'Open'), Closed: addSide(root, 'Closed') };
    onOpen = vi.fn();
    onClose = vi.fn();
    sign = new Sign('src', root, 'NeonTube.mp3', onOpen, onClose);
    sign.start();
  });

  it('should start open, without running an action', () => {
    expect(shown()).toEqual(['Open']);
    expect(onOpen).not.toHaveBeenCalled();
  });

  describe('when its Close action runs', () => {
    beforeEach(() => {
      sign.close();
      sign.update(0.016);
    });

    it('should show its Closed side, play its sound and run On Close once', () => {
      expect(shown()).toEqual(['Closed']);
      expect(ecs.AudioSource.get(sign.entity).audioClipUrl).toBe('src/NeonTube.mp3');
      sign.update(0.016);
      expect(onClose).toHaveBeenCalledOnce();
    });

    it('should show its Open side and run On Open when toggled', () => {
      sign.toggle();
      sign.update(0.016);
      expect(shown()).toEqual(['Open']);
      expect(onOpen).toHaveBeenCalledOnce();
    });
  });

  it('should sync nothing to other players', () => {
    expect(composite.components.map(({ name }) => name)).not.toContain(
      'core-schema::Sync-Components',
    );
  });
});

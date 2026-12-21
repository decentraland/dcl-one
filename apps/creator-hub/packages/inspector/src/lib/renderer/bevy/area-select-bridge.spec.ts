import type { Entity } from '@dcl/ecs';

import { createEmitter } from '../../utils/emitter';
import type { RendererEvents } from '../types';
import { createAreaSelectBridge } from './area-select-bridge';
import type { AreaSelectBridge } from './area-select-bridge';
import { boxHull } from './gltf-hulls';
import type { Hull } from './gltf-hulls';

describe('createAreaSelectBridge', () => {
  const LEFT = 600 as Entity;
  const RIGHT = 601 as Entity;
  const camera = {
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    fovY: Math.PI / 2,
  };

  let engineWindow: Window;
  let container: HTMLElement;
  let channel: { onmessage: ((ev: { data: unknown }) => void) | null; close: () => void };
  let selections: RendererEvents['areaSelect'][];
  let hulls: { preload: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn> };
  let enabled: boolean;
  let bridge: AreaSelectBridge;

  const pointer = (type: string, x: number, y: number, init: MouseEventInit = {}) => {
    const buttons = type === 'pointerup' ? 0 : 1;
    const event = new MouseEvent(type, { clientX: x, clientY: y, buttons, ...init });
    engineWindow.dispatchEvent(event);
  };
  const post = (msg: unknown) => channel.onmessage?.({ data: { to: 'page', msg } });
  const press = (x: number, y: number, init?: MouseEventInit) => {
    pointer('pointerdown', x, y, init);
    post({ kind: 'area-press' });
  };
  const release = async (x: number, y: number, init?: MouseEventInit) => {
    pointer('pointerup', x, y, init);
    post({ kind: 'area-release', camera });
    await new Promise(resolve => setTimeout(resolve));
  };
  const rectangle = () => container.querySelector<HTMLElement>('.BevyAreaSelect')!;
  const isShown = () => rectangle().style.display !== 'none';

  beforeEach(() => {
    engineWindow = Object.assign(new EventTarget(), {
      innerWidth: 1000,
      innerHeight: 1000,
    }) as unknown as Window;
    container = document.createElement('div');
    document.body.appendChild(container);
    channel = { onmessage: null, close: vi.fn() };
    selections = [];
    const events = createEmitter<RendererEvents>();
    events.on('areaSelect', event => selections.push(event));
    const items = new Map<Entity, Hull[]>([
      [LEFT, [boxHull([-6, -1, 9], [-4, 1, 11])]],
      [RIGHT, [boxHull([4, -1, 9], [6, 1, 11])]],
    ]);
    hulls = { preload: vi.fn(), read: vi.fn(async () => items) };
    enabled = true;
    bridge = createAreaSelectBridge({
      events,
      engineWindow,
      container,
      hulls,
      isEnabled: () => enabled,
      channel,
    });
  });

  afterEach(() => {
    bridge.disconnect();
    container.remove();
  });

  it('should select the items the rectangle touches', async () => {
    press(100, 100);
    pointer('pointermove', 450, 900);
    await release(450, 900);
    expect(selections).toEqual([{ entities: [LEFT], mode: 'replace' }]);
  });

  it('should ignore a release without a usable camera', async () => {
    press(0, 0);
    pointer('pointerup', 1000, 1000);
    post({ kind: 'area-release' });
    post({ kind: 'area-release', camera: { ...camera, fovY: null } });
    await new Promise(resolve => setTimeout(resolve));
    expect(hulls.read).not.toHaveBeenCalled();
    expect(selections).toEqual([]);
  });

  it('should select nothing when the items can not be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    hulls.read.mockRejectedValue(new Error('broken'));
    press(0, 0);
    await release(1000, 1000);
    expect(selections).toEqual([]);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it('should report an empty area', async () => {
    press(450, 10);
    await release(550, 60);
    expect(selections).toEqual([{ entities: [], mode: 'replace' }]);
  });

  it('should add with Shift and remove with Ctrl or Cmd, as held on release', async () => {
    press(0, 0);
    await release(1000, 1000, { shiftKey: true });
    press(0, 0, { shiftKey: true });
    await release(1000, 1000, { ctrlKey: true });
    press(0, 0);
    await release(1000, 1000, { metaKey: true });
    expect(selections.map(({ mode }) => mode)).toEqual(['add', 'remove', 'remove']);
  });

  it('should treat a press that barely moves as a click', async () => {
    press(100, 100);
    pointer('pointermove', 103, 102);
    expect(isShown()).toBe(false);
    await release(103, 102);
    expect(bridge.isDrag()).toBe(false);
    expect(selections).toEqual([]);
  });

  it('should draw the rectangle in any direction, kept inside the viewport', async () => {
    press(500, 500);
    pointer('pointermove', -200, 250);
    const { left, top, width, height } = rectangle().style;
    expect({ left, top, width, height }).toEqual({
      left: '0%',
      top: '25%',
      width: '50%',
      height: '25%',
    });
    await release(-200, 250);
    expect(isShown()).toBe(false);
  });

  it('should load the models once the rectangle appears', () => {
    press(0, 0);
    expect(hulls.preload).not.toHaveBeenCalled();
    pointer('pointermove', 100, 100);
    pointer('pointermove', 200, 200);
    expect(hulls.preload).toHaveBeenCalledTimes(1);
  });

  it('should draw nothing for a press that grabbed a gizmo handle', () => {
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 400, 400);
    expect(isShown()).toBe(false);
  });

  it('should select when the whole drag happened before the agent answered', async () => {
    pointer('pointerdown', 0, 0);
    pointer('pointermove', 1000, 1000);
    pointer('pointerup', 1000, 1000);
    post({ kind: 'area-press' });
    await release(1000, 1000);
    expect(selections).toEqual([{ entities: [LEFT, RIGHT], mode: 'replace' }]);
  });

  it('should ignore drags while disabled, with Alt, or with another button', async () => {
    press(0, 0, { altKey: true });
    await release(1000, 1000, { altKey: true });
    press(0, 0, { button: 2, buttons: 2 });
    await release(1000, 1000, { button: 2 });
    enabled = false;
    press(0, 0);
    await release(1000, 1000);
    expect(bridge.isDrag()).toBe(false);
    expect(selections).toEqual([]);
  });

  describe('when the drag is cancelled', () => {
    const cancelled = async () => {
      expect(isShown()).toBe(false);
      await release(1000, 1000);
      expect(bridge.isDrag()).toBe(true);
      expect(selections).toEqual([]);
    };

    beforeEach(() => {
      press(0, 0);
      pointer('pointermove', 500, 500);
    });

    it.each([
      ['the viewport', () => engineWindow],
      ['the editor', () => window],
    ])('should select nothing after Escape in %s, and keep the key', async (_, target) => {
      const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      target().dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      await cancelled();
    });

    it('should select nothing after a second button is pressed', async () => {
      pointer('pointermove', 600, 600, { buttons: 3 });
      await cancelled();
    });

    it('should select nothing after the window loses focus', async () => {
      engineWindow.dispatchEvent(new Event('blur'));
      await cancelled();
    });
  });

  it('should leave Escape alone when no rectangle is drawn', () => {
    press(0, 0);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    engineWindow.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it.each([
    ['a later press', () => pointer('pointerdown', 10, 10)],
    ['Play', () => (enabled = false)],
  ])('should drop a selection superseded by %s while models load', async (_, supersede) => {
    let loaded = (_: Map<Entity, Hull[]>) => {};
    hulls.read.mockReturnValue(new Promise(resolve => (loaded = resolve)));
    press(0, 0);
    await release(1000, 1000);
    supersede();
    loaded(new Map([[LEFT, [boxHull([-1, -1, 9], [1, 1, 11])]]]));
    await new Promise(resolve => setTimeout(resolve));
    expect(selections).toEqual([]);
  });

  it('should stop listening and remove the rectangle when disconnected', () => {
    bridge.disconnect();
    expect(rectangle()).toBeNull();
    expect(channel.onmessage).toBeNull();
    pointer('pointerdown', 0, 0);
    pointer('pointermove', 500, 500);
    expect(bridge.isDrag()).toBe(false);
  });
});

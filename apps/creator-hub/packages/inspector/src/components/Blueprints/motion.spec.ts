import type { Entity } from '@dcl/ecs';

import type { IRenderer } from '../../lib/renderer/types';
import type { Move, OpenDocument } from '../../lib/sdk/blueprints';
import type { SdkContextValue } from '../../lib/sdk/context';
import { createMotion } from './motion';

const TOP = 512 as Entity;
const COPIES = [600, 601] as Entity[];
const TRANSFORM = {
  position: { x: 1, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 2, y: 2, z: 2 },
  parent: 0 as Entity,
};
const POSE = { position: { x: 0, y: 5, z: -20 }, target: { x: 0, y: 0, z: 0 }, fov: 0.8 };

function setUp() {
  const calls: string[] = [];
  const previews: { entity: Entity; scale: { x: number } }[] = [];
  const renderer = {
    camera: {
      getPose: () => POSE,
      flyTo: vi.fn((_position, _target, ms: number) => calls.push(`fly ${ms}`)),
    },
    editorCamera: { getMode: () => 'free' },
    getCanvas: () => null,
    getBounds: async () => ({ min: { x: -1, y: 0, z: -1 }, max: { x: 1, y: 4, z: 1 } }),
    preview: vi.fn((transforms: typeof previews) => previews.push(...transforms)),
    setOutlined: vi.fn(),
    setSelectionVisible: vi.fn(),
  };
  const Transform = { has: () => true, getOrNull: () => TRANSFORM };
  const scene = { renderer: renderer as unknown as IRenderer, components: { Transform } };
  const motion = createMotion(scene as unknown as SdkContextValue);
  const document = { id: 'gate', top: TOP } as OpenDocument;
  const swap = vi.fn(async () => void calls.push('swap'));
  const move = (move: Partial<Move>) =>
    motion.present({ from: null, to: 'gate', document, way: 'in', changed: [], ...move }, swap);
  return { renderer, calls, previews, motion, move, swap };
}

const reduceMotion = (matches: boolean) =>
  vi.stubGlobal('matchMedia', () => ({ matches }) as MediaQueryList);

describe('going into a blueprint and back', () => {
  beforeEach(() => reduceMotion(false));
  afterEach(() => vi.unstubAllGlobals());

  it('should show it first and fly to it after, and fly back before the scene returns', async () => {
    const { move, calls } = setUp();
    await move({});
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual(['swap', expect.stringMatching(/^fly [1-9]/)]);

    calls.length = 0;
    await move({ from: 'gate', to: null, document: null, way: 'out' });
    expect(calls).toEqual([expect.stringMatching(/^fly [1-9]/), 'swap']);
  });

  it('should let the copies that changed grow, and leave them as big as they are', async () => {
    const { move, previews, renderer } = setUp();
    await move({ from: 'gate', to: null, document: null, way: 'out', changed: COPIES });
    await vi.waitFor(() => expect(renderer.setOutlined).toHaveBeenLastCalledWith([]), 4000);
    for (const copy of COPIES) {
      const sizes = previews.filter(({ entity }) => entity === copy).map(({ scale }) => scale.x);
      expect(sizes[0]).toBeLessThan(2);
      expect(sizes.at(-1)).toBeCloseTo(2);
    }
  });

  it('should jump when the creator asked for less motion', async () => {
    reduceMotion(true);
    const { move, calls, renderer } = setUp();
    await move({});
    expect(calls).toEqual(['swap', 'fly 0']);
    calls.length = 0;
    await move({ from: 'gate', to: null, document: null, way: 'out', changed: COPIES });
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(calls).toEqual(['swap', 'fly 0']);
    expect(renderer.preview).not.toHaveBeenCalled();
  });
});

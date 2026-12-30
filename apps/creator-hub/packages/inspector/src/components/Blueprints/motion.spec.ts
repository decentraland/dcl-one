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

/** A viewport that shows one color, in a page that can read it. */
function createViewport() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 100;
  document.body.append(canvas);
  const colors = new Map<HTMLCanvasElement, number>([[canvas, 0]]);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return {
      drawImage: (from: HTMLCanvasElement) => void colors.set(this, colors.get(from) ?? 0),
      getImageData: () => ({ data: new Uint8ClampedArray(4 * 4).fill(colors.get(this) ?? 0) }),
    } as unknown as CanvasRenderingContext2D;
  } as never);
  const animate = vi.fn(() => ({}));
  HTMLElement.prototype.animate = animate as never;
  return { canvas, animate, show: (color: number) => void colors.set(canvas, color) };
}

function setUp(canvas: HTMLCanvasElement | null = null) {
  const calls: string[] = [];
  const previews: { entity: Entity; scale: { x: number } }[] = [];
  const renderer = {
    camera: {
      getPose: () => POSE,
      flyTo: vi.fn((_position, _target, ms: number) => calls.push(`fly ${ms}`)),
    },
    editorCamera: { getMode: () => 'free' },
    getCanvas: () => canvas,
    getBounds: async () => ({ min: { x: -1, y: 0, z: -1 }, max: { x: 1, y: 4, z: 1 } }),
    preview: vi.fn((transforms: typeof previews) => previews.push(...transforms)),
    setOutlined: vi.fn(),
    setSelectionVisible: vi.fn(),
    whenDrawn: undefined as IRenderer['whenDrawn'],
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

  it('should end where the scene was seen from when it goes back before it arrived', async () => {
    const { move, renderer } = setUp();
    const { flyTo } = renderer.camera;
    await move({});
    await move({ from: 'gate', to: null, document: null, way: 'out' });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(flyTo).toHaveBeenLastCalledWith(POSE.position, POSE.target, expect.any(Number));

    // The blueprint is seen from where the camera was on its way to, not from the scene.
    await move({});
    await vi.waitFor(() => expect(flyTo).toHaveBeenCalledTimes(2));
    expect(flyTo.mock.lastCall?.[0]).not.toEqual(POSE.position);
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

  describe('with a picture of what was there over it', () => {
    let viewport: ReturnType<typeof createViewport>;
    const pictures = () => document.querySelectorAll('canvas[aria-hidden]');
    const waitMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    beforeEach(() => void (viewport = createViewport()));
    afterEach(() => {
      vi.restoreAllMocks();
      document.body.replaceChildren();
    });

    it.each([true, false])(
      'should keep it until the blueprint is drawn: less motion %s',
      async isReduced => {
        reduceMotion(isReduced);
        const { move, swap } = setUp(viewport.canvas);
        let draw = () => {};
        swap.mockImplementationOnce(() => new Promise<void>(resolve => (draw = resolve)));
        const done = move({});
        await vi.waitFor(() => expect(swap).toHaveBeenCalled());
        await waitMs(200);
        expect(pictures()).toHaveLength(1);
        expect(viewport.animate).not.toHaveBeenCalled();

        draw();
        await done;
        expect(viewport.animate).toHaveBeenCalledTimes(isReduced ? 0 : 1);
        expect(pictures()).toHaveLength(isReduced ? 0 : 1);
      },
    );

    it('should take it away when showing the blueprint fails', async () => {
      const { move, swap } = setUp(viewport.canvas);
      swap.mockRejectedValueOnce(new Error('gone'));
      await expect(move({})).rejects.toThrow('gone');
      expect(pictures()).toHaveLength(0);
    });

    describe('and taking the picture of a blueprint', () => {
      const [SCENE_COLOR, BLUEPRINT_COLOR] = [10, 20];
      const show = async () => {};
      const sdk = { components: { Transform: { getOrNull: () => TRANSFORM } } };
      const GATE = { id: 'gate', top: TOP, sdk } as unknown as OpenDocument;

      it('should take it once the viewport shows the blueprint from there', async () => {
        const { motion, renderer } = setUp(viewport.canvas);
        // Where the camera is said to be is where it was told to go.
        renderer.camera.flyTo.mockImplementation((position, target) => {
          renderer.camera.getPose = () => ({ ...POSE, position, target });
          return 0;
        });
        viewport.show(SCENE_COLOR);
        let answer = () => {};
        renderer.whenDrawn = () => new Promise<void>(resolve => (answer = resolve));
        const taken: (number | undefined)[] = [];
        vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
          this: HTMLCanvasElement,
          done,
        ) {
          taken.push(this.getContext('2d')?.getImageData(0, 0, 1, 1).data[0]);
          done(new Blob(['picture']));
        });

        const picture = motion.takePicture(GATE, show, show);
        await waitMs(500);
        expect(taken).toEqual([]);

        viewport.show(BLUEPRINT_COLOR);
        answer();
        expect(await picture).not.toBeNull();
        expect(taken).toEqual([BLUEPRINT_COLOR]);
      });

      it('should take none when the viewport does not answer', async () => {
        const { motion, renderer } = setUp(viewport.canvas);
        renderer.whenDrawn = () => new Promise<void>(() => {});
        const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob');

        expect(await motion.takePicture(GATE, show, show)).toBeNull();
        expect(toBlob).not.toHaveBeenCalled();
        expect(pictures()).toHaveLength(0);
      });

      it('should uncover the viewport when it fails, without waiting for it again', async () => {
        const { motion } = setUp(viewport.canvas);
        const fail = async () => {
          throw new Error('no answer');
        };
        const never = () => new Promise<void>(() => {});
        await expect(motion.takePicture(GATE, fail, never)).rejects.toThrow('no answer');
        expect(pictures()).toHaveLength(0);
      });
    });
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

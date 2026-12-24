import type { Entity } from '@dcl/ecs';
import { Quaternion, Vector3 } from '@dcl/ecs-math';

import { getWorldTransform } from '../../lib/logic/transform-input/apply';
import type { Bounds, IRenderer } from '../../lib/renderer/types';
import type { Motion, Move, OpenDocument } from '../../lib/sdk/blueprints';
import type { SdkContextValue } from '../../lib/sdk/context';

/** How long what goes away takes to fade, and the camera to fly, in ms. */
const FADE = 260;
const FLY_IN = 460;
const FLY_OUT = 380;
/** The camera leaves once most of what is left behind is gone: it would show twice. */
const FLY_AFTER = 100;

const GROW = 620;
const GROW_FROM = 0.8;
/** How long after one copy the next starts to grow, and for all of them to have started. */
const GROW_STEP = 130;
const GROW_SPREAD = 1200;
const MAX_GROWING = 24;

/** The frames it takes for the camera to be somewhere else, and that to be drawn. */
const FRAMES_TO_DRAW = 6;
const BOUNDS_TIMEOUT = 300;

/**
 * What was asked of the engine takes some frames to be drawn, more with many parts. The picture
 * over the viewport stays until what is under it is another one, and that holds still.
 */
const LOOK_SIZE = 64;
/** The share of the pixels that differ in another picture, and in one that moves. */
const OTHER = 0.05;
const MOVING = 0.02;
const STILL_FRAMES = 4;
/** How long it may stay the same, as from a blueprint to one like it, and move. */
const OTHER_TIMEOUT = 250;
const STILL_TIMEOUT = 700;

const PICTURE_SIZE = 256;
/** Where a picture is taken from: in front, a bit to the side and above. */
const PICTURE_SIDE = Vector3.normalize({ x: 0.65, y: 0.55, z: 1 });

type Pose = { position: Vector3; target: Vector3 };

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const waitFrames = async (count: number) => {
  for (let i = 0; i < count; i++) {
    // A window that is not on screen draws none.
    await Promise.race([new Promise(resolve => requestAnimationFrame(resolve)), wait(50)]);
  }
};

const isMotionReduced = () =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** Slows down past the end and comes back to it. */
const easeOutBack = (t: number) => 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2;

/** Returns a function that reads a canvas as a few pixels. */
function createLook() {
  const small = document.createElement('canvas');
  small.width = small.height = LOOK_SIZE;
  const context = small.getContext('2d', { willReadFrequently: true });
  return (canvas: HTMLCanvasElement): Uint8ClampedArray => {
    context?.drawImage(canvas, 0, 0, LOOK_SIZE, LOOK_SIZE);
    return context?.getImageData(0, 0, LOOK_SIZE, LOOK_SIZE).data ?? new Uint8ClampedArray();
  };
}

/** The share of the pixels that are not the same to the eye, from 0 to 1. */
export function getDifference(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    const isOther = [0, 1, 2].some(channel => Math.abs(a[i + channel] - b[i + channel]) > 24);
    if (isOther) count++;
  }
  return a.length ? count / (a.length / 4) : 0;
}

/** Keeps what the viewport shows now over it, until it is lifted. */
function dropVeil(renderer: IRenderer) {
  const canvas = renderer.getCanvas?.();
  const viewport = canvas?.ownerDocument.defaultView?.frameElement ?? canvas;
  const parent = viewport?.parentElement;
  if (!canvas?.width || !canvas.height || !viewport || !parent) return null;

  const veil = document.createElement('canvas');
  veil.width = canvas.width;
  veil.height = canvas.height;
  veil.getContext('2d')?.drawImage(canvas, 0, 0);
  veil.setAttribute('aria-hidden', 'true');
  // A panel that opens or closes meanwhile makes the viewport wider or narrower around its middle.
  Object.assign(veil.style, {
    position: 'absolute',
    inset: '0',
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    pointerEvents: 'none',
  });
  viewport.after(veil);
  const look = createLook();
  const before = look(veil);
  return {
    /** Resolves once what the viewport shows has taken the place of this. */
    replaced: async () => {
      const start = performance.now();
      let last = before;
      let still = 0;
      let isOther = false;
      while (still < STILL_FRAMES) {
        await waitFrames(1);
        const elapsed = performance.now() - start;
        if (elapsed > STILL_TIMEOUT) return;
        const now = look(canvas);
        isOther ||= elapsed > OTHER_TIMEOUT || getDifference(before, now) > OTHER;
        still = isOther && getDifference(last, now) < MOVING ? still + 1 : 0;
        last = now;
      }
    },
    remove: () => veil.remove(),
    fade: () => {
      const fade = veil.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: FADE,
        easing: 'ease-in-out',
      });
      fade.onfinish = () => veil.remove();
      fade.oncancel = () => veil.remove();
    },
  };
}

/** Where to look at all of it from, on the side that `direction` points away from. */
function frame({ min, max }: Bounds, direction: Vector3, fov: number): Pose {
  const target = Vector3.scale(Vector3.add(min, max), 0.5);
  const radius = Math.max(Vector3.distance(min, max) / 2, 0.5);
  const distance = (radius / Math.sin(fov / 2)) * 1.1;
  return { position: Vector3.subtract(target, Vector3.scale(direction, distance)), target };
}

/** How the viewport goes from the scene to a blueprint and back. */
export function createMotion(scene: SdkContextValue): Motion {
  const { renderer } = scene;
  const { camera } = renderer;
  const poses = new Map<string | null, Pose>();
  let veil: ReturnType<typeof dropVeil> = null;
  let growing = 0;
  let takeOff: ReturnType<typeof setTimeout> | undefined;
  let flight: { pose: Pose; end: number } | null = null;

  // The camera of the player goes with the player.
  const canFly = () => !!camera.flyTo && (renderer.editorCamera?.getMode() ?? 'free') === 'free';
  const fly = ({ position, target }: Pose, ms: number) => {
    if (!canFly()) return;
    flight = { pose: { position, target }, end: performance.now() + ms };
    camera.flyTo?.(position, target, ms);
  };
  const flyAfter = (delay: number, pose: Pose, ms: number) => {
    flight = { pose, end: performance.now() + delay + ms };
    takeOff = setTimeout(() => fly(pose, ms), delay);
  };
  /** Where the camera is, or where it is on its way to. */
  const getPose = (): Pose =>
    flight && performance.now() < flight.end ? flight.pose : camera.getPose();
  const cover = () => {
    veil?.remove();
    veil = dropVeil(renderer);
  };
  const getBounds = (document: OpenDocument) =>
    Promise.race([
      renderer.getBounds?.(document.top) ?? null,
      wait(BOUNDS_TIMEOUT).then(() => null),
    ]);

  /** Where the camera goes for what comes on screen. */
  const findPose = async ({ to, document, way }: Move): Promise<Pose | null> => {
    const known = poses.get(to);
    if (known || way !== 'in' || !document) return known ?? null;
    const bounds = await getBounds(document);
    if (!bounds) return null;
    const { position, target, fov } = camera.getPose();
    return frame(bounds, Vector3.normalize(Vector3.subtract(target, position)), fov);
  };

  /** Shows which copies changed: one after another they grow into what they are now. */
  const grow = async (entities: readonly Entity[]) => {
    const { Transform } = scene.components;
    const run = ++growing;
    const tops = entities.filter(entity => Transform.has(entity)).slice(0, MAX_GROWING);
    if (!tops.length || !renderer.preview) return;
    const step = Math.min(GROW_STEP, GROW_SPREAD / tops.length);
    const start = performance.now();
    const waiting = new Set(tops);
    let outlined = '';
    while (waiting.size && run === growing) {
      const now = performance.now() - start;
      const moving = tops.filter((top, i) => waiting.has(top) && now >= i * step);
      const transforms = moving.flatMap(entity => {
        const t = Math.min((now - tops.indexOf(entity) * step) / GROW, 1);
        if (t === 1) waiting.delete(entity);
        const transform = Transform.getOrNull(entity);
        if (!transform) return [];
        const size = GROW_FROM + (1 - GROW_FROM) * easeOutBack(t);
        return [{ ...transform, entity, scale: Vector3.scale(transform.scale, size) }];
      });
      renderer.preview(transforms);
      const next = moving.join();
      if (next !== outlined) renderer.setOutlined?.(moving);
      outlined = next;
      await waitFrames(1);
    }
    if (run === growing) renderer.setOutlined?.([]);
  };

  /** Ends it with every copy as big as it is. */
  const stopGrowing = (entities: readonly Entity[]) => {
    growing++;
    const { Transform } = scene.components;
    renderer.setOutlined?.([]);
    renderer.preview?.(
      entities.flatMap(entity => {
        const transform = Transform.getOrNull(entity);
        return transform ? [{ ...transform, entity }] : [];
      }),
    );
  };
  let grown: readonly Entity[] = [];

  return {
    async present(move, swap) {
      if (grown.length) stopGrowing(grown);
      grown = [];
      if (canFly()) poses.set(move.from, getPose());
      // It may go back before it left for the blueprint.
      clearTimeout(takeOff);
      const { way, to, changed } = move;
      const isReduced = isMotionReduced();
      const back = poses.get(to);
      if (way === 'out' && back && canFly() && !isReduced) {
        fly(back, FLY_OUT);
        await wait(FLY_OUT + 30);
      }
      cover();
      let pose: Pose | null;
      try {
        await swap();
        pose = await findPose(move);
        if (pose && (way === 'across' || isReduced)) fly(pose, 0);
        await veil?.replaced();
      } catch (error) {
        veil?.remove();
        throw error;
      }
      if (isReduced) return veil?.remove();
      veil?.fade();
      if (way === 'in' && pose) flyAfter(FLY_AFTER, pose, FLY_IN);
      if (to === null && changed.length) {
        grown = changed;
        setTimeout(() => void grow(changed), FADE);
      }
    },

    async takePicture(document) {
      if (!canFly() || !renderer.getCanvas) return null;
      const bounds = await getBounds(document);
      if (!bounds) return null;
      const before = getPose();
      const { fov } = camera.getPose();
      const { Transform } = document.sdk.components;
      const { rotation } = getWorldTransform(document.top, entity => Transform.getOrNull(entity));
      const side = Vector3.rotate(PICTURE_SIDE, Quaternion.normalize(rotation));
      cover();
      try {
        renderer.setSelectionVisible?.(false);
        fly(frame(bounds, Vector3.negate(side), fov), 0);
        await waitFrames(FRAMES_TO_DRAW);
        return await crop(renderer.getCanvas());
      } finally {
        renderer.setSelectionVisible?.(true);
        fly(before, 0);
        await waitFrames(FRAMES_TO_DRAW);
        veil?.remove();
      }
    },

    forget: id => void poses.delete(id),
  };
}

/** The middle of the viewport as a small square picture. */
async function crop(canvas: HTMLCanvasElement | null): Promise<Uint8Array | null> {
  if (!canvas) return null;
  const size = Math.min(canvas.width, canvas.height);
  const picture = document.createElement('canvas');
  picture.width = picture.height = PICTURE_SIZE;
  const x = (canvas.width - size) / 2;
  const y = (canvas.height - size) / 2;
  picture.getContext('2d')?.drawImage(canvas, x, y, size, size, 0, 0, PICTURE_SIZE, PICTURE_SIZE);
  const blob = await new Promise<Blob | null>(done => picture.toBlob(done, 'image/jpeg', 0.85));
  return blob && new Uint8Array(await blob.arrayBuffer());
}

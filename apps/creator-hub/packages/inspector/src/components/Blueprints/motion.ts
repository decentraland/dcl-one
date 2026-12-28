import type { Entity } from '@dcl/ecs';
import { Quaternion, Vector3 } from '@dcl/ecs-math';

import { getWorldTransform } from '../../lib/logic/transform-input/apply';
import type { Bounds, IRenderer } from '../../lib/renderer/types';
import type { Motion, Move, OpenDocument } from '../../lib/sdk/blueprints';
import type { SdkContextValue } from '../../lib/sdk/context';
import { replaceBackground } from './cut-out';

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
/** The floor, the outlines and the handles take longer to go: another scene draws them in Bevy. */
const FRAMES_FOR_PICTURE = 14;
const BOUNDS_TIMEOUT = 300;

const PICTURE_SIZE = 256;
/** `--blueprint-picture`, the color of a card around a picture. */
const PICTURE_BACKGROUND = [53, 66, 79] as const;
/** How long the camera can take to be where a picture is taken from. */
const PICTURE_TIMEOUT = 1500;
/** Where a picture is taken from: in front, a bit to the side and above. */
const PICTURE_SIDE = Vector3.normalize({ x: 0.65, y: 0.55, z: 1 });

/** The room around what is in a picture, of which little is needed. */
const PICTURE_MARGIN = 1.02;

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
  return {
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
function frame({ min, max }: Bounds, direction: Vector3, fov: number, margin = 1.1): Pose {
  const target = Vector3.scale(Vector3.add(min, max), 0.5);
  const radius = Math.max(Vector3.distance(min, max) / 2, 0.5);
  const distance = (radius / Math.sin(fov / 2)) * margin;
  return { position: Vector3.subtract(target, Vector3.scale(direction, distance)), target };
}

const isAt = ({ position, target }: Pose, pose: Pose) => {
  const [is, should] = [
    Vector3.subtract(target, position),
    Vector3.subtract(pose.target, pose.position),
  ];
  return (
    Vector3.distance(position, pose.position) < 0.01 &&
    Vector3.dot(Vector3.normalize(is), Vector3.normalize(should)) > 0.9999
  );
};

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
  const settle = () => {
    if (grown.length) stopGrowing(grown);
    grown = [];
  };

  return {
    async present(move, swap) {
      settle();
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
        await waitFrames(FRAMES_TO_DRAW);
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

    async takePicture(document, show, restore) {
      if (!canFly() || !renderer.getCanvas) return null;
      const before = getPose();
      const { fov } = camera.getPose();
      const { Transform } = document.sdk.components;
      const { rotation } = getWorldTransform(document.top, entity => Transform.getOrNull(entity));
      const side = Vector3.rotate(PICTURE_SIDE, Quaternion.normalize(rotation));
      cover();
      try {
        renderer.setSelectionVisible?.(false);
        await show();
        const bounds = await getBounds(document);
        if (!bounds) return null;
        const pose = frame(bounds, Vector3.negate(side), fov, PICTURE_MARGIN);
        const end = performance.now() + PICTURE_TIMEOUT;
        fly(pose, 0);
        while (!isAt(camera.getPose(), pose)) {
          if (performance.now() > end) return null;
          await waitFrames(1);
        }
        await waitFrames(FRAMES_FOR_PICTURE);
        return await crop(renderer.getCanvas());
      } finally {
        renderer.setSelectionVisible?.(true);
        fly(before, 0);
        await restore();
        await waitFrames(FRAMES_FOR_PICTURE);
        veil?.remove();
      }
    },

    showChanged(copies) {
      settle();
      if (isMotionReduced()) return;
      grown = copies;
      void grow(copies);
    },

    forget: id => void poses.delete(id),
  };
}

/** The middle of the viewport as a small square picture. */
async function crop(canvas: HTMLCanvasElement | null): Promise<Uint8Array | null> {
  if (!canvas) return null;
  const size = Math.min(canvas.width, canvas.height);
  const x = (canvas.width - size) / 2;
  const y = (canvas.height - size) / 2;
  const large = createCanvas(PICTURE_SIZE * 2);
  large.context?.drawImage(canvas, x, y, size, size, 0, 0, PICTURE_SIZE * 2, PICTURE_SIZE * 2);
  const image = large.context?.getImageData(0, 0, PICTURE_SIZE * 2, PICTURE_SIZE * 2);
  if (!image) return null;
  replaceBackground(image, PICTURE_BACKGROUND);
  large.context?.putImageData(image, 0, 0);
  const { canvas: picture, context } = createCanvas(PICTURE_SIZE);
  if (context) context.imageSmoothingQuality = 'high';
  context?.drawImage(large.canvas, 0, 0, PICTURE_SIZE, PICTURE_SIZE);
  const blob = await new Promise<Blob | null>(done => picture.toBlob(done, 'image/jpeg', 0.9));
  return blob && new Uint8Array(await blob.arrayBuffer());
}

function createCanvas(size: number) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  return { canvas, context: canvas.getContext('2d') };
}

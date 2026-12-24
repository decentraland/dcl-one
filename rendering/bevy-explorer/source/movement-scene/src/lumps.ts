// The lumps of dust the locomotion effects throw (locomotion-vfx.ts): entities of the scene that draw one lit mesh, so
// the engine's sun, ambient light, a scene's own light and the fog light them as they light everything else. A lump
// flies on a Tween that moves and scales it at once, and a TweenSequence takes it through its phases. Both are written
// once, as it is thrown: the engine plays each phase, and the SDK starts the next one when the engine reports the last
// one done (its tween system, which any explorer that does not play sequences itself leaves on).
import {
  engine, Entity, GltfContainer, GltfNodeModifiers, PBTween, Transform, Tween, TweenSequence, TweenState,
  TweenStateStatus,
} from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'

// The mesh is about 3 m across, so a lump's scale is about a third of its width.
export const LUMP_MODEL = 'assets/models/dust-lump.glb';

// What every lump draws from, each on its own: s, its life; its scale at a phase's `size` of 1; m/s, its speed.
export const LUMP_LIFE = { min: 0.1, max: 0.3 };
export const LUMP_SCALE = { min: 0, max: 0.1 };
export const LUMP_SPEED = 2;

// A phase of a lump's flight, linear from the end of the one before it: `until`, the share of the life it ends at;
// `size`, the lump's size there, times its scale; `reach`, how far it has flown by then, in lives at LUMP_SPEED.
export type Phase = { until: number; size: number; reach: number };

// A burst of lumps thrown from one place, facing +z.
export type Burst = {
  lumps: number;
  phases: readonly Phase[]; // the last ends at 1 with a size of 0: a lump shrinks away, it does not fade
  direction: (random: () => number) => Vector3; // the unit vector a lump flies along
  start: (random: () => number) => number; // m, how far along it the lump starts
};

// The times (s) a flight's tweens take for its phases to end as near their shares of `life` as frames of `frame` s
// allow. A tween stands at its start on the frame that starts it and ends on the first frame at or past its time, and
// the next one starts a frame after that: a phase ends up to a frame late, and each change of phase adds a frame, so
// phases as long as their shares would make a flight of three about 3.5 frames longer than its life. Here each phase
// ends on a whole frame, the nearest to its share and at least one after its start, and its tween's time is half a frame
// short of that, so frames up to half a frame off still end it there. A flight takes at least 2 frames a phase less one:
// on long frames the shortest lives are longer than drawn.
export function phaseTimes(phases: readonly Phase[], life: number, frame: number): number[] {
  let start = 0;
  return phases.map(({ until }) => {
    const end = Math.max(start + 1, Math.round((until * life) / frame));
    const time = (end - start - 0.5) * frame;
    start = end + 1;
    return time;
  });
}

// A lump's flight from `at`, facing `facing`, on frames of `frame` s: its first tween and the ones after it. The last
// one does not play: it holds the lump at its end, at a scale of 0, and only the engine's report of it says `paused`.
function flight(
  burst: Burst, at: Vector3.ReadonlyVector3, facing: Quaternion.ReadonlyQuaternion, frame: number, random: () => number,
): PBTween[] {
  const between = ({ min, max }: { min: number; max: number }) => min + (max - min) * random();
  const direction = Vector3.rotate(burst.direction(random), facing);
  const start = burst.start(random);
  const life = between(LUMP_LIFE);
  const scale = between(LUMP_SCALE);
  const position = (reach: number) => Vector3.add(at, Vector3.scale(direction, start + LUMP_SPEED * life * reach));
  const times = phaseTimes(burst.phases, life, frame);
  let from: Phase = { until: 0, size: 0, reach: 0 };
  const phases = burst.phases.map((phase, i) => {
    const tween: PBTween = {
      duration: times[i] * 1000,
      easingFunction: 0, // EF_LINEAR
      mode: {
        $case: 'moveRotateScale',
        moveRotateScale: {
          positionStart: position(from.reach), positionEnd: position(phase.reach),
          // every lump is turned the same way, whichever way the avatar faces
          rotationStart: Quaternion.Identity(), rotationEnd: Quaternion.Identity(),
          scaleStart: Vector3.scale(Vector3.One(), scale * from.size), scaleEnd: Vector3.scale(Vector3.One(), scale * phase.size),
        },
      },
    };
    from = phase;
    return tween;
  });
  const end = position(from.reach);
  const landed: PBTween = {
    duration: 1,
    easingFunction: 0,
    playing: false,
    mode: {
      $case: 'moveRotateScale',
      moveRotateScale: {
        positionStart: end, positionEnd: end, rotationStart: Quaternion.Identity(), rotationEnd: Quaternion.Identity(),
        scaleStart: Vector3.Zero(), scaleEnd: Vector3.Zero(),
      },
    },
  };
  return [...phases, landed];
}

// The most bursts of `phases` phases in the air at once, for bursts at least `interval` s apart but for `slack` s, on
// ticks up to `tick` s. A phase starts on the frame its tween is written and ends on the first frame at or past its
// time, and the next tick reads that and starts the next one: a flight takes less than two ticks a phase longer than its
// life, and the tick after it reads the report of the tween that ends it.
export function burstsAtOnce(phases: number, interval: number, tick: number, slack = 0): number {
  return Math.ceil((LUMP_LIFE.max + (2 * phases + 1) * tick + slack) / interval - 1e-9);
}

// A fixed set of lumps, made as the scene starts and thrown again and again. A lump waits at a scale of 0, where it
// draws nothing.
export class LumpPool {
  readonly lumps: Entity[] = [];
  private readonly flying = new Set<Entity>();

  constructor(private readonly size: number, private readonly random: () => number = () => Math.random()) {}

  init() {
    for (let i = 0; i < this.size; i++) {
      const lump = engine.addEntity();
      Transform.create(lump, { scale: Vector3.Zero() });
      GltfContainer.create(lump, { src: LUMP_MODEL, visibleMeshesCollisionMask: 0, invisibleMeshesCollisionMask: 0 });
      GltfNodeModifiers.create(lump, { modifiers: [{ path: '', castShadows: false }] });
      this.lumps.push(lump);
    }
  }

  // The start of a tick: the lumps whose flight is over may be thrown again. A lump's life is the engine's, counted from
  // the frame after its throw: the lump is taken back when the engine reports the end of its flight, not once a time has
  // passed on the scene's clock, which a long frame after the throw would run past while the lump is still in the air.
  tick() {
    for (const lump of this.flying) if (landed(lump)) this.flying.delete(lump);
  }

  // Throws a burst from `at`, facing `facing`, as many of its lumps as wait, on frames of about `frame` s. The lumps
  // thrown.
  throw(burst: Burst, at: Vector3.ReadonlyVector3, facing: Quaternion.ReadonlyQuaternion, frame: number): number {
    const waiting = this.lumps.filter((lump) => !this.flying.has(lump)).slice(0, burst.lumps);
    for (const lump of waiting) {
      const [first, ...sequence] = flight(burst, at, facing, frame, this.random);
      Tween.createOrReplace(lump, first);
      TweenSequence.createOrReplace(lump, { sequence });
      this.flying.add(lump);
    }
    return waiting.length;
  }
}

// The SDK takes each tween off the sequence as it starts it, and the last one, which does not play, once the engine has
// reported the last phase done. `completed` would not tell that: on the tick after a phase starts, the engine may not
// have played a frame of it yet, and its report is still the phase before's.
function landed(lump: Entity): boolean {
  return TweenSequence.get(lump).sequence.length === 0
    && TweenState.getOrNull(lump)?.state === TweenStateStatus.TS_PAUSED;
}

// The lumps of dust that the locomotion effects throw. A lump's Tween and TweenSequence are written once, as it is
// thrown, and deleted once it lands. The engine plays each tween, and the SDK's tween system starts the next one when
// the engine reports the last one done.
import {
  EasingFunction, engine, Entity, GltfContainer, GltfNodeModifiers, PBTween, Transform, Tween, TweenSequence,
  TweenState, TweenStateStatus,
} from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'

// The mesh is about 3 m across, so a lump's scale is about a third of its width in m.
export const LUMP_MODEL = 'assets/models/dust-lump.glb';

// Each lump draws its life (s) and its scale from these ranges. The scale applies at a phase's `size` of 1. Speed: m/s.
export const LUMP_LIFE = { min: 0.1, max: 0.3 };
export const LUMP_SCALE = { min: 0, max: 0.1 };
export const LUMP_SPEED = 2;

// A phase of a lump's flight, linear from the end of the phase before it:
// - until: the share of the life at which the phase ends
// - size: the lump's size there, times its scale
// - reach: the distance flown by then, in lives at LUMP_SPEED
export type Phase = { until: number; size: number; reach: number };

// A burst of lumps from one place, with +z along the facing.
export type Burst = {
  lumps: number;
  phases: readonly Phase[]; // the last ends at 1 with a size of 0, because a lump does not fade
  direction: (random: () => number) => Vector3; // the unit vector a lump flies along
  start: (random: () => number) => number; // m, how far along it the lump starts
};

// The tween times (s) that end each phase as near its share of `life` as frames of `frame` s allow. A tween ends on the
// first frame at or past its time, and the next tween starts one frame later. So each phase ends on the whole frame
// nearest to its share, at least one frame after its start, and its time is half a frame short of that frame, so that
// frames up to half a frame off still end it there. A flight lasts at least 2 frames a phase minus one, so on long
// frames the shortest lives last longer than drawn.
export function phaseTimes(phases: readonly Phase[], life: number, frame: number): number[] {
  let start = 0;
  return phases.map(({ until }) => {
    const end = Math.max(start + 1, Math.round((until * life) / frame));
    const time = (end - start - 0.5) * frame;
    start = end + 1;
    return time;
  });
}

// The tweens of a lump's flight. The last tween does not play: it holds the lump at a scale of 0, and the engine
// reports it paused once the flight is over (landed).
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
      easingFunction: EasingFunction.EF_LINEAR,
      mode: {
        $case: 'moveRotateScale',
        moveRotateScale: {
          positionStart: position(from.reach), positionEnd: position(phase.reach),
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
    easingFunction: EasingFunction.EF_LINEAR,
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
// ticks up to `tick` s. A flight lasts less than two ticks a phase past its life, and one more tick reads its end.
export function burstsAtOnce(phases: number, interval: number, tick: number, slack = 0): number {
  return Math.ceil((LUMP_LIFE.max + (2 * phases + 1) * tick + slack) / interval - 1e-9);
}

// A waiting lump has a scale of 0, so it draws nothing.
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

  // Takes back the lumps whose flight is over. The pool waits for the engine's report, not for a time on the scene's
  // clock, because a long frame after the throw runs that clock past a lump that is still in the air. A landed lump's
  // tweens go, because the SDK's tween system visits every entity with a Tween on each tick; the engine leaves the
  // lump where its last tween put it, at a scale of 0.
  tick() {
    for (const lump of this.flying) {
      if (!landed(lump)) continue;
      Tween.deleteFrom(lump);
      TweenSequence.deleteFrom(lump);
      this.flying.delete(lump);
    }
  }

  // Throws as many of the burst's lumps as wait, for frames of about `frame` s. Returns the number thrown.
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

// The SDK removes the last tween from the sequence once the engine reports the last phase done. TS_COMPLETED does not
// tell the end: on the tick after a phase starts, the engine's report can still be of the phase before.
function landed(lump: Entity): boolean {
  return TweenSequence.get(lump).sequence.length === 0
    && TweenState.getOrNull(lump)?.state === TweenStateStatus.TS_PAUSED;
}

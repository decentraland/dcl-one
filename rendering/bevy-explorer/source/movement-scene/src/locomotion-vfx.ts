import { AvatarAnchorPointType, AvatarAttach, engine, Entity, Transform } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { previousFrame } from './clock'
import { AIR_JUMP_COOLDOWN } from './constants'
import { LOCOMOTION } from './character-animator'
import { Burst, burstsAtOnce, LumpPool } from './lumps'
import {
  type AvatarSounds, ClipTracker, type Foot, type Footstep, LEAD_FRAME, MARK_FEET, markTime, STEP_MARKS, stepAllowed,
  STEPS, type SoundTick,
} from './sounds'

// s: the least time between two jump puffs, and between two landing puffs. The ring has none.
export const DUST_INTERVAL = 0.25

export type MovementEvents = {
  jump: boolean;
  airJump: boolean;
  landing: boolean;
};

// landsIn: the time (s) from the engine's last report of the step's clip until its foot lands.
export type Puff = Footstep & { landsIn: number };

// The puff of a jump, a landing and a step: lumps from within a ball of PUFF_RADIUS m, thrown up and down alike over
// PUFF_ARC radians from straight behind the avatar round its right side. The lumps thrown down sink into the ground,
// so a puff shows about half of its lumps.
const PUFF_RADIUS = 0.11;
const PUFF_ARC = 2;
export const PUFF: Burst = {
  lumps: 5,
  phases: [
    { until: 0.132, size: 0.996, reach: 0.201 },
    { until: 0.494, size: 0.728, reach: 0.861 },
    { until: 1, size: 0, reach: 1.165 },
  ],
  direction: (random) => {
    const y = 2 * random() - 1;
    const across = Math.sqrt(1 - y * y);
    const angle = PUFF_ARC * random();
    return Vector3.create(Math.sin(angle) * across, y, -Math.cos(angle) * across);
  },
  start: (random) => PUFF_RADIUS * Math.cbrt(random()),
};

// m: the radius of the circle that the ring's lumps start from
const RING_RADIUS = 0.2;
export const RING: Burst = {
  lumps: 20,
  phases: [
    { until: 0.117, size: 1.482, reach: 0.175 },
    { until: 0.5, size: 1.051, reach: 0.749 },
    { until: 1, size: 0, reach: 0.974 },
  ],
  direction: (random) => {
    const angle = 2 * Math.PI * random();
    return Vector3.create(Math.sin(angle), 0, Math.cos(angle));
  },
  start: () => RING_RADIUS,
};

// frames: the lead of the footstep dust over the step sounds (StepsAhead)
export const STEP_LEAD = 2;

// s: the longest tick on which the pool holds every lump of every effect, each as often as its events allow.
export const POOL_TICK = 1 / 30;
// The slack in burstsAtOnce: a step is taken up to STEP_LEAD ticks before it lands, on a tick up to one late. A ring
// plays up to a tick late, because the model steps within a tick. Rings can come AIR_JUMP_COOLDOWN apart, although an
// airtime has one air jump: ground under an air jump's held height ends the airtime before the launch.
const STEP_INTERVAL = Math.min(...Object.values(STEPS).map(({ interval }) => interval));
export const POOL_SIZE =
  PUFF.lumps * (2 * burstsAtOnce(PUFF.phases.length, DUST_INTERVAL, POOL_TICK)
    + burstsAtOnce(PUFF.phases.length, STEP_INTERVAL, POOL_TICK, (STEP_LEAD + 1) * POOL_TICK))
  + RING.lumps * burstsAtOnce(RING.phases.length, AIR_JUMP_COOLDOWN, POOL_TICK, POOL_TICK);

// The player at the engine's last report. position: its feet. velocity: m/s. frame: s, the frame that this tick's
// reply moves the player for.
export type PlayerMotion = {
  position: Vector3.ReadonlyVector3; rotation: Quaternion.ReadonlyQuaternion; velocity: Vector3.ReadonlyVector3;
  frame: number;
};

// Where the player's feet stand `ahead` s after the report, at the report's height unless `vertical`. A burst starts
// there, because its lumps stay where they are thrown and the frame that shows them comes after the report.
function feetAt({ position, velocity }: PlayerMotion, ahead: number, vertical = false): Vector3 {
  const y = vertical ? position.y + velocity.y * ahead : position.y;
  return Vector3.create(position.x + velocity.x * ahead, y, position.z + velocity.z * ahead);
}

// m: the sole lies at most this far below the foot's bone
export const ANKLE_HEIGHT = 0.1;

// m: how far ahead of the player's feet, along its facing, each gait's clip has the foot's bone on the foot's mark
const LANDING_REACH: Record<string, number> = { [LOCOMOTION.walk]: 0.275, [LOCOMOTION.jog]: 0.228, [LOCOMOTION.run]: 0.213 };

// An entity attached to each foot's bone. The engine writes its pose back from the player's last frame, with the
// position relative to the player's and not turned into the player's facing.
export class Feet {
  // left, then right
  readonly feet: Entity[] = [];

  init() {
    for (const anchorPointId of [AvatarAnchorPointType.AAPT_LEFT_FOOT, AvatarAnchorPointType.AAPT_RIGHT_FOOT]) {
      const foot = engine.addEntity();
      AvatarAttach.create(foot, { anchorPointId });
      this.feet.push(foot);
    }
  }

  // A foot's sole relative to the player's feet: ANKLE_HEIGHT below the bone, but not below the player's feet. Before
  // the engine writes the pose, the player's feet.
  sole(foot: Foot): Vector3 {
    const bone = Transform.getOrNull(this.feet[foot === 'right' ? 1 : 0])?.position ?? Vector3.Zero();
    return Vector3.create(bone.x, bone.y - Math.min(Math.max(bone.y, 0), ANKLE_HEIGHT), bone.z);
  }

  // Where a foot in its swing lands on its mark of the clip `src`, relative to the player's feet at that time: at the
  // clip's reach along `facing`, as far to the side as the foot is now, at the player's height. The foot's pose is not
  // used, because the swing's last frames bring the foot down and back, so the pose is still ahead and above.
  landing(foot: Foot, src: string, facing: Quaternion.ReadonlyQuaternion): Vector3 {
    const right = Vector3.rotate(Vector3.Right(), facing);
    const side = Vector3.scale(right, Vector3.dot(this.sole(foot), right));
    return Vector3.add(side, Vector3.scale(Vector3.rotate(Vector3.Forward(), facing), LANDING_REACH[src] ?? 0));
  }
}

// ticks: a flight's frame is the median of this many ticks' frames. Up to 3 long frames change no flight, and a new
// frame rate counts from its 4th tick.
const FLIGHT_FRAMES = 7;

export class LocomotionVfx {
  private lastJumpDust = -Infinity;
  private lastLandingDust = -Infinity;
  private frames: number[] = [];

  constructor(
    private readonly lumps: Pick<LumpPool, 'tick' | 'throw'>, private readonly feet: Pick<Feet, 'sole' | 'landing'>,
    private readonly player: () => PlayerMotion,
  ) {}

  update(now: number, events: MovementEvents, steps: readonly Puff[]) {
    this.lumps.tick();
    const player = this.player();
    // the lumps fly on the frames after this one, so the flight uses the median frame: this frame alone may be a hitch.
    // It counts no frame longer than LEAD_FRAME, as the steps' lead does.
    if (player.frame > 0) this.frames = [...this.frames, Math.min(player.frame, LEAD_FRAME)].slice(-FLIGHT_FRAMES);
    const flightFrame = median(this.frames) ?? player.frame;
    // StepsAhead already holds the steps apart, so every step puffs
    for (const { src, foot, landsIn } of steps) {
      // the player's report is later than the clip's by the engine's last frame before the tick, however many frames
      // the tick covers
      const ahead = landsIn - previousFrame;
      const at = ahead > 0 ? Vector3.add(feetAt(player, ahead), this.feet.landing(foot, src, player.rotation))
        : Vector3.add(player.position, this.feet.sole(foot));
      this.lumps.throw(PUFF, at, player.rotation, flightFrame);
    }
    // jumps, landings and air jumps happen on the frame that this tick's reply moves. The dust stays at the ground; the
    // press's frame still moves an air jump up or down, and its hover holds that height.
    const burst = (effect: Burst, vertical = false) =>
      this.lumps.throw(effect, feetAt(player, player.frame, vertical), player.rotation, flightFrame) > 0;
    if (events.jump && now - this.lastJumpDust >= DUST_INTERVAL && burst(PUFF)) this.lastJumpDust = now;
    if (events.landing && now - this.lastLandingDust >= DUST_INTERVAL && burst(PUFF)) this.lastLandingDust = now;
    if (events.airJump) burst(RING, true);
  }
}

// The median of `values`, the lower of the middle two; undefined for none.
function median(values: readonly number[]): number | undefined {
  return [...values].sort((a, b) => a - b)[(values.length - 1) >> 1];
}

// time: s on the scene's clock, when the foot lands
type Taken = Footstep & { time: number };

// The steps the footstep dust puffs for: the steps the sounds hear, taken up to STEP_LEAD frames of the clip sooner.
// The lumps that a tick throws first show STEP_LEAD frames after the report that the tick reads, so the dust takes a
// step when the clip reaches its mark by then.
export class StepsAhead {
  private readonly clip = new ClipTracker(STEP_LEAD);
  // s on the scene's clock: when the last taken step lands
  private stepTime = -Infinity;
  // the taken steps that the sounds have not heard yet, oldest first, and the clock time of the last take
  private unheard: Taken[] = [];
  private takenAt = -Infinity;

  // `heard`: the step the sounds heard on this tick, with when its foot landed.
  update(t: SoundTick, heard?: Taken): Puff[] {
    const steps: Puff[] = [];
    if (heard !== undefined) {
      // A taken step of the heard foot that lands within `near` of it is the same step, on any clip, because a clip
      // that changes before the foot lands moves the landing.
      const near = STEPS[t.gait].interval / 2;
      const same = this.unheard.find((s) => s.foot === heard.foot && Math.abs(s.time - heard.time) < near);
      if (same === undefined && t.time - this.takenAt >= near) {
        steps.push({ src: heard.src, foot: heard.foot, landsIn: 0 });
        this.takenAt = t.time;
        this.stepTime = Math.max(this.stepTime, heard.time);
      }
      // steps that land before the heard one are never heard
      const heardAt = same?.time ?? heard.time - near;
      this.unheard = this.unheard.filter((s) => s.time > heardAt);
    }
    for (const { src, foot, time } of this.ahead(t)) {
      steps.push({ src, foot, landsIn: Math.max(0, time - t.time) });
      this.unheard.push({ src, foot, time });
      this.takenAt = t.time;
    }
    return steps;
  }

  private ahead(t: SoundTick): Taken[] {
    const steps: Taken[] = [];
    for (const crossed of this.clip.crossed(t)) {
      // the slide's marks are not steps
      if (STEP_MARKS[crossed.src] === undefined) continue;
      const time = markTime(t, crossed);
      if (!stepAllowed(t, time, this.stepTime)) continue;
      this.stepTime = time;
      steps.push({ src: crossed.src, foot: MARK_FEET[crossed.mark], time });
    }
    return steps;
  }
}

// The sounds update first, because the effects play on the jumps, air jumps and landings that the sounds heard on this
// tick. Returns the sound clips to play. `controlled`: this scene's AvatarMovement is the one the engine uses. While
// another scene's is, the model's jumps and steps are not the avatar's, so the effects throw nothing; the sounds, the
// steps and the pool still update, and the sounds go out in a reply the engine does not use.
export function soundsThenEffects(
  sounds: AvatarSounds, steps: StepsAhead, vfx: Pick<LocomotionVfx, 'update'>, t: SoundTick, controlled: boolean,
): string[] {
  const clips = sounds.update(t);
  const heard = sounds.heardStep && { ...sounds.heardStep, time: sounds.stepTime };
  const taken = steps.update(t, heard);
  const events = controlled ? { jump: sounds.heardJump, airJump: sounds.heardAirJump, landing: sounds.heardLanding }
    : { jump: false, airJump: false, landing: false };
  vfx.update(t.time, events, controlled ? taken : []);
  return clips;
}

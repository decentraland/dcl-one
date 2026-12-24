// The local player's locomotion effects: dust where a jump leaves the ground and where a fall lands, a ring where an
// air jump starts, and dust at the foot of each footstep. The dust and the ring play on the jumps, air jumps and
// landings the scene's sounds hear (sounds.ts), and the footstep dust on the steps they hear, each taken up to a few
// frames sooner (StepsAhead). All of them throw lumps from one pool (lumps.ts).
import { AvatarAnchorPointType, AvatarAttach, engine, Entity, Transform } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { previousFrame } from './clock'
import { AIR_JUMP_COOLDOWN } from './constants'
import { LOCOMOTION } from './character-animator'
import { Burst, burstsAtOnce, LumpPool } from './lumps'
import {
  type AvatarSounds, ClipTracker, type Foot, type Footstep, MARK_FEET, markTime, STEP_MARKS, stepAllowed, STEPS,
  type SoundTick,
} from './sounds'

// s: the least time between two jump puffs, and between two landing puffs. The ring has none.
export const DUST_INTERVAL = 0.25

// ---------------------------------------------------------------- events

export type MovementEvents = {
  jump: boolean; // a jump leaves the ground: the jump sound plays
  airJump: boolean; // an air jump starts: the air jump sound plays
  landing: boolean; // the avatar lands: the landing sound plays
};

// A step whose dust puffs on a tick, and how long (s) after the engine's last report of its clip its foot lands.
export type Puff = Footstep & { landsIn: number };

// ---------------------------------------------------------------- the effects

// A jump's, a landing's and a step's puff, on every gait: lumps thrown from within a small ball, up and down alike, over
// the 2 radians of the compass from straight behind the avatar round its right side. Those thrown down sink into the
// ground they start on, so a puff shows about half of its lumps. They grow at once, then shrink as they slow down. The
// ball's radius is in m.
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

// An air jump's ring: lumps half as large again, thrown out level all round from a circle, its radius in m.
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

// The footstep dust is taken STEP_LEAD frames before its sound (StepsAhead).
export const STEP_LEAD = 2;

// s: the longest tick on which the pool holds every lump of every effect, each as often as its events allow. On longer
// ticks an effect takes the lumps the others leave, and throws fewer when none wait.
export const POOL_TICK = 1 / 30;
// Jumps come at most once a DUST_INTERVAL, as do landings. Steps come at least the shortest gait's interval apart by the
// time they land, and are taken up to STEP_LEAD ticks before that, on a tick up to one late. Air jumps come as close as
// AIR_JUMP_COOLDOWN apart by the model's clock, though an airtime has one: ground that meets the avatar while an air jump
// holds its height ends the airtime before the launch. The model steps within a tick, so a ring plays up to a tick late.
const STEP_INTERVAL = Math.min(...Object.values(STEPS).map(({ interval }) => interval));
export const POOL_SIZE =
  PUFF.lumps * (2 * burstsAtOnce(PUFF.phases.length, DUST_INTERVAL, POOL_TICK)
    + burstsAtOnce(PUFF.phases.length, STEP_INTERVAL, POOL_TICK, (STEP_LEAD + 1) * POOL_TICK))
  + RING.lumps * burstsAtOnce(RING.phases.length, AIR_JUMP_COOLDOWN, POOL_TICK, POOL_TICK);

// ---------------------------------------------------------------- where they play

// The player as the engine last reported it, and how it moves: its feet, its facing, its velocity (m/s) and the frame
// (s) this tick's reply moves it for.
export type PlayerMotion = {
  position: Vector3.ReadonlyVector3; rotation: Quaternion.ReadonlyQuaternion; velocity: Vector3.ReadonlyVector3;
  frame: number;
};

// Where the player's feet stand `ahead` s after the report. The lumps stay in the world where they are thrown, and the
// frame that shows them is past the report, so they start where the avatar has moved to across the ground by then.
function feetAt({ position, velocity }: PlayerMotion, ahead: number): Vector3 {
  return Vector3.create(position.x + velocity.x * ahead, position.y, position.z + velocity.z * ahead);
}

// m: a footstep's puff starts at most this far below the foot's bone, at the sole: on the ground under a planted foot.
export const ANKLE_HEIGHT = 0.1;

// m: how far ahead of the player's feet, along its facing, each gait's clip has a foot's bone on the foot's mark.
const LANDING_REACH: Record<string, number> = { [LOCOMOTION.walk]: 0.275, [LOCOMOTION.jog]: 0.228, [LOCOMOTION.run]: 0.213 };

// The feet: an entity attached to each foot's bone. The engine writes its pose back from the player's last frame, its
// position from the player's and not turned into the player's facing.
export class Feet {
  // the attached entities, left and right
  readonly feet: Entity[] = [];

  init() {
    for (const anchorPointId of [AvatarAnchorPointType.AAPT_LEFT_FOOT, AvatarAnchorPointType.AAPT_RIGHT_FOOT]) {
      const foot = engine.addEntity();
      AvatarAttach.create(foot, { anchorPointId });
      this.feet.push(foot);
    }
  }

  // A foot's sole from the player's feet: at most ANKLE_HEIGHT below the bone and not below the player's feet. The
  // player's feet until the engine has written the pose.
  sole(foot: Foot): Vector3 {
    const bone = Transform.getOrNull(this.feet[foot === 'right' ? 1 : 0])?.position ?? Vector3.Zero();
    return Vector3.create(bone.x, bone.y - Math.min(Math.max(bone.y, 0), ANKLE_HEIGHT), bone.z);
  }

  // Where a foot still in its swing will land on its mark of the clip `src`, from the player's feet then: at the clip's
  // reach along `facing`, as far to its side as the foot is now, on the ground the player stands on. The swing's last
  // frames bring the foot down and back under the avatar, up to 0.15 m a frame on the run, so its pose now is ahead of
  // that place and above it.
  landing(foot: Foot, src: string, facing: Quaternion.ReadonlyQuaternion): Vector3 {
    const right = Vector3.rotate(Vector3.Right(), facing);
    const side = Vector3.scale(right, Vector3.dot(this.sole(foot), right));
    return Vector3.add(side, Vector3.scale(Vector3.rotate(Vector3.Forward(), facing), LANDING_REACH[src] ?? 0));
  }
}

// The ticks whose frames a flight's frame is the median of: up to 3 long frames among them change no flight, and a new
// frame rate counts from its 4th tick on.
const FLIGHT_FRAMES = 7;

export class LocomotionVfx {
  private lastJumpDust = -Infinity;
  private lastLandingDust = -Infinity;
  // s: the frames of the last FLIGHT_FRAMES ticks, oldest first
  private frames: number[] = [];

  constructor(
    private readonly lumps: Pick<LumpPool, 'tick' | 'throw'>, private readonly feet: Pick<Feet, 'sole' | 'landing'>,
    private readonly player: () => PlayerMotion,
  ) {}

  // A tick at `now` s: its events and the steps the footstep dust takes on it (StepsAhead).
  update(now: number, events: MovementEvents, steps: readonly Puff[]) {
    this.lumps.tick();
    const player = this.player();
    // a burst starts where this tick's frame moves the avatar, but its lumps fly on the frames after it, which are as
    // long as the last ones were: this one alone may be a hitch
    if (player.frame > 0) this.frames = [...this.frames, player.frame].slice(-FLIGHT_FRAMES);
    const flightFrame = median(this.frames) ?? player.frame;
    // every step taken puffs, where its foot lands or, landed already, where it is: StepsAhead holds them apart
    for (const { src, foot, landsIn } of steps) {
      // the player's report is later than the clip's (SoundTick.time) by the engine's last frame before the tick,
      // however many frames the tick covers
      const ahead = landsIn - previousFrame;
      const at = ahead > 0 ? Vector3.add(feetAt(player, ahead), this.feet.landing(foot, src, player.rotation))
        : Vector3.add(player.position, this.feet.sole(foot));
      this.lumps.throw(PUFF, at, player.rotation, flightFrame);
    }
    // the avatar jumps, lands and air jumps on the frame this tick's reply moves
    const burst = (effect: Burst) => this.lumps.throw(effect, feetAt(player, player.frame), player.rotation, flightFrame) > 0;
    if (events.jump && now - this.lastJumpDust >= DUST_INTERVAL && burst(PUFF)) this.lastJumpDust = now;
    if (events.landing && now - this.lastLandingDust >= DUST_INTERVAL && burst(PUFF)) this.lastLandingDust = now;
    if (events.airJump) burst(RING);
  }
}

// The median of `values`, the lower of the middle two; undefined for none.
function median(values: readonly number[]): number | undefined {
  return [...values].sort((a, b) => a - b)[(values.length - 1) >> 1];
}

// The footsteps the dust puffs for: the steps the sounds hear (sounds.ts), each taken sooner by the clip's playback of
// up to STEP_LEAD frames. A tick reads the engine's report of a frame, and the lumps it throws first show STEP_LEAD
// frames after that report, so a step heard on the tick its clip crosses a mark would puff that long after the foot
// landed. A tick here takes every step whose mark the clip reaches by the frame its lumps show on, from the sounds' clip
// tracker with a lead of STEP_LEAD frames (ClipTracker), so a puff shows about as the foot lands. It holds the steps
// apart by the sounds' step rule (stepAllowed): each gait's least time between the marks, none in the air or in a creep.
// A step comes here before its sound by up to STEP_LEAD × LEAD_FRAME s and the frame over which the sounds may hear it
// late, or with it. A step the sounds hear is the one taken for its foot to land within half the gait's least time of
// it, on whichever clip took it: a clip that changes before the foot lands moves the landing, and that step may have
// come up to that much sooner still. A step the sounds hear that none was taken for (a clip that changes under the step
// takes the step of the clip it leaves, and holds the next one back) is taken on the tick its sound plays, unless a step
// was taken less than half the gait's least time before.

// A step taken: its clip, its foot and the time (s, the scene's clock) it lands.
type Taken = Footstep & { time: number };
export class StepsAhead {
  private readonly clip = new ClipTracker(STEP_LEAD);
  // s, the scene's clock: the time the last step taken lands
  private stepTime = -Infinity;
  // the steps taken that the sounds have not heard yet, oldest first, and the clock when the last step was taken
  private unheard: Taken[] = [];
  private takenAt = -Infinity;

  // The steps to puff on a tick, with the step the sounds `heard` on it and the time (s) its foot landed.
  update(t: SoundTick, heard: Footstep | undefined, heardTime = t.time): Puff[] {
    const steps: Puff[] = [];
    if (heard !== undefined) {
      // the step taken for the mark heard: of its foot, landing within half the gait's least time of it, on whichever
      // clip took it (a clip that changes between the step taken and its sound still lands that foot)
      const near = STEPS[t.gait].interval / 2;
      const same = this.unheard.find((s) => s.foot === heard.foot && Math.abs(s.time - heardTime) < near);
      if (same === undefined && t.time - this.takenAt >= near) {
        steps.push({ ...heard, landsIn: 0 });
        this.takenAt = t.time;
        this.stepTime = Math.max(this.stepTime, heardTime);
      }
      // the steps that land before the one heard will not be heard
      const heardAt = same?.time ?? heardTime - near;
      this.unheard = this.unheard.filter((s) => s.time > heardAt);
    }
    for (const { src, foot, time } of this.ahead(t)) {
      steps.push({ src, foot, landsIn: Math.max(0, time - t.time) });
      this.unheard.push({ src, foot, time });
      this.takenAt = t.time;
    }
    return steps;
  }

  // The steps of the marks the tracker takes on the tick, those the sounds' step rule lets through.
  private ahead(t: SoundTick): Taken[] {
    const steps: Taken[] = [];
    for (const crossed of this.clip.crossed(t)) {
      // the slide's marks are no steps
      if (STEP_MARKS[crossed.src] === undefined) continue;
      const time = markTime(t, crossed);
      if (!stepAllowed(t, time, this.stepTime)) continue;
      this.stepTime = time;
      steps.push({ src: crossed.src, foot: MARK_FEET[crossed.mark], time });
    }
    return steps;
  }
}

// A tick's sounds, then its effects, both at the sounds' clock: the dust and the ring take the jump, the air jump and
// the landing the sounds heard on this tick, so they play with their sounds, and the footstep dust the steps `steps`
// takes. The clips the sounds play on the tick.
export function soundsThenEffects(
  sounds: AvatarSounds, steps: StepsAhead, vfx: Pick<LocomotionVfx, 'update'>, t: SoundTick,
): string[] {
  const clips = sounds.update(t);
  const events = { jump: sounds.heardJump, airJump: sounds.heardAirJump, landing: sounds.heardLanding };
  vfx.update(t.time, events, steps.update(t, sounds.heardStep, sounds.stepTime));
  return clips;
}

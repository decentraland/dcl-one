// The local player's locomotion effects: dust where a jump leaves the ground and where a fall lands, a ring where an
// air jump starts, dust at the foot of each footstep, and the glider's wind. The dust and the ring play on the jumps,
// air jumps and landings the scene's sounds hear (sounds.ts), and the footstep dust on the steps they hear, each taken
// up to a few frames sooner (StepsAhead). The scene draws them all with the SDK's ParticleSystem, from a fixed set of
// emitters that cost nothing while they wait.
import {
  AvatarAnchorPointType, AvatarAttach, engine, Entity, ParticleSystem, PBParticleSystem, PBParticleSystem_BlendMode,
  PBParticleSystem_PlaybackState, PBParticleSystem_SimulationSpace, Transform,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import { LOCOMOTION } from './character-animator'
import { AIR_JUMP_COOLDOWN, MAX_TICK_TIME } from './constants'
import {
  type AvatarSounds, type Foot, type Footstep, MARK_FEET, STEP_MARKS, STEP_MOVE_BLEND, STEPS, type SoundTick,
} from './sounds'

// s: the least time between two jump puffs, and between two landing puffs. The ring has none.
export const DUST_INTERVAL = 0.25

// ---------------------------------------------------------------- events

export type MovementEvents = {
  jump: boolean; // a jump leaves the ground: the jump sound plays
  airJump: boolean; // an air jump starts: the air jump sound plays
  landing: boolean; // the avatar lands: the landing sound plays
};

// ---------------------------------------------------------------- emitter pool

// One pool slot: armed (stopped, ready to play), playing until its particles are gone, then stopped for
// STOPPED_TICKS. The engine restarts an emitter's bursts when it sees it go from stopped to playing. It applies each
// scene tick's writes in its own frame (a scene has one tick in flight), but it reads the emitters at another point
// of the frame, so it may see two ticks' writes at once: a stop and a play on the next tick would reach it as one
// playing emitter, and the burst would not play. A slot stopped for two ticks plays again at least two frames after
// its stop, and the engine reads the emitters in the frame between.
const STOPPED_TICKS = 2;

type Slot = { state: 'armed' | 'playing' | 'stopped'; until: number; stoppedTicks: number };

export class BurstPool {
  private readonly slots: Slot[];
  // the slot after the last one claimed
  private next = 0;

  constructor(size: number, private readonly lifetime: number) {
    this.slots = Array.from({ length: size }, () => ({ state: 'armed', until: 0, stoppedTicks: 0 }));
  }

  // The start of a tick at `now` s: the slots stopped for STOPPED_TICKS are armed, and the playing slots whose
  // particles are gone stop. Returns the slots to stop.
  tick(now: number): number[] {
    const stop: number[] = [];
    this.slots.forEach((slot, i) => {
      if (slot.state === 'stopped') {
        if (slot.stoppedTicks >= STOPPED_TICKS) slot.state = 'armed';
        else slot.stoppedTicks += 1;
      } else if (slot.state === 'playing' && now >= slot.until) {
        slot.state = 'stopped';
        slot.stoppedTicks = 1;
        stop.push(i);
      }
    });
    return stop;
  }

  // An armed slot to play a burst at `now`, the first from the one after the last claimed, so the slots take turns; or
  // undefined when none is: the burst is dropped.
  claim(now: number): number | undefined {
    const size = this.slots.length;
    for (let k = 0; k < size; k++) {
      const i = (this.next + k) % size;
      if (this.slots[i].state !== 'armed') continue;
      this.slots[i] = { state: 'playing', until: now + this.lifetime, stoppedTicks: 0 };
      this.next = (i + 1) % size;
      return i;
    }
    return undefined;
  }
}

export type Emitter = {
  tick(now: number): void;
  burst(now: number): boolean;
};

// The gaits whose steps puff, each its own puff.
export type StepGait = 'walk' | 'jog' | 'run';
// The footstep dust: a burst at the `foot` that comes down, the `gait`'s puff.
type FeetEmitter = {
  tick(now: number): void;
  burst(now: number, gait: StepGait, foot: Foot): boolean;
};

// An emitter's position and rotation from its parent.
type Place = { position: Vector3.ReadonlyVector3; rotation: Quaternion.ReadonlyQuaternion };

// degrees: the arc about upright across which the emitters roll their lumps. A particle system has one start rotation
// for all its particles, so each emitter rolls the lumps it throws in the screen plane by an angle of its own
// (`initialRotation`), and one puff after another is turned another way as well as shown from another side. A lump's
// sheet is the lump lit from above, and a roll turns its light with it: within this arc the light still comes from
// above. No lump spins (no `rotationOverTime`).
export const ROLL_ARC = 60;

// Where an emitter's roll comes in a set of `of` emitters that take turns: the first of the pool's emitters takes the
// set's `first`th place, and each next one `step` places on. A pool's own emitters take turns among themselves; the
// footstep dust's two feet take turns, so a gait's emitters on both feet are one set.
type Turn = { first: number; step: number; of: number };

// degrees clockwise on screen: the start roll of the emitter in place `k` of an even number `n` that take turns, the
// last one's turn followed by the first's. The n rolls lie evenly across ROLL_ARC, the lower half one side of upright
// and the upper half the other. The places take the halves two at a time (lower, upper, upper, lower, and so on), each
// half in its order, so each place rolls the other way from the place two after it: a foot's emitters, which take
// every other turn, and a pool's emitters that share a sheet, every other one, roll both ways. In a set of four, as
// every pool's and every gait's is, the rolls in turn are -30, +10, +30 and -10 degrees: each at least a third of the
// arc from the one before it, and of two turns in a row one is twice that, so the rolls never creep one way.
export function emitterRoll(k: number, n: number): number {
  if (n < 2) return 0;
  const place = k % n;
  const quarter = place % 4;
  const upper = quarter === 1 || quarter === 2;
  const spread = (upper ? n / 2 : 0) + 2 * Math.floor(place / 4) + (quarter < 2 ? 0 : 1);
  return ROLL_ARC * (spread / (n - 1) - 0.5);
}

type BurstEffect = {
  particles: PBParticleSystem; // a one-shot burst, simulated in world space
  rotation: Quaternion.ReadonlyQuaternion; // of the emitter
  poolSize: number;
  sheet: (side: number) => string; // the lump's sheet from a side (dustSheet, ringSheet)
};

// A pool of entities that play one burst effect where their parent is. The emitters are children of the entity they
// follow, at its origin, so the engine places each burst where that entity is on the frame it plays: a position the
// scene wrote would be the player's position from its last report, a frame or more behind a moving avatar. The
// particles stay where they were thrown (world space). Each emitter shows the lump from its own side (its effect's
// sheet) and rolls it its own way (emitterRoll), and the emitters take turns, so one puff after another shows the lump
// from another side, turned another way.
export class BurstEmitters implements Emitter {
  private readonly pool: BurstPool;
  private readonly entities: Entity[] = [];

  constructor(private readonly effect: BurstEffect) {
    this.pool = new BurstPool(effect.poolSize, effect.particles.lifetime ?? 0);
  }

  // `parent`: the entity the emitters follow; the player's entity has its origin at the feet, under the centre.
  // `side`: the first emitter's side of the lump, the next one's the side after it.
  // `turn`: the emitters' places in the set that takes turns, for their rolls; by default the pool's own.
  init(parent: Entity, side = 0, turn: Turn = { first: 0, step: 1, of: this.effect.poolSize }) {
    for (let i = 0; i < this.effect.poolSize; i++) {
      const entity = engine.addEntity();
      Transform.create(entity, { parent, rotation: this.effect.rotation });
      ParticleSystem.create(entity, {
        ...this.effect.particles,
        texture: { src: this.effect.sheet(side + i) },
        initialRotation: Quaternion.fromEulerDegrees(0, 0, emitterRoll(turn.first + turn.step * i, turn.of)),
        playbackState: PBParticleSystem_PlaybackState.PS_STOPPED,
      });
      this.entities.push(entity);
    }
  }

  tick(now: number) {
    for (const i of this.pool.tick(now)) {
      ParticleSystem.getMutable(this.entities[i]).playbackState = PBParticleSystem_PlaybackState.PS_STOPPED;
    }
  }

  // `place`, when given, sets the emitter from its parent for this burst.
  burst(now: number, place?: Place): boolean {
    const i = this.pool.claim(now);
    if (i === undefined) return false;
    const entity = this.entities[i];
    if (place !== undefined) {
      const transform = Transform.getMutable(entity);
      transform.position = Vector3.clone(place.position);
      transform.rotation = Quaternion.create(place.rotation.x, place.rotation.y, place.rotation.z, place.rotation.w);
    }
    ParticleSystem.getMutable(entity).playbackState = PBParticleSystem_PlaybackState.PS_PLAYING;
    return true;
  }
}

// ---------------------------------------------------------------- the effects

// The cone's axis is the emitter's forward. Turned up, it throws the particles up and out from the feet; the dust's
// leans back over the avatar's back, so the dust is kicked up and back behind it, a jogging or running step's low along
// the ground. A cone throws a particle further from its axis the further from the disc's centre it starts, up to the
// cone's angle at its rim, so the lumps of one puff part: some rise, some skim back.
const UP = Quaternion.fromEulerDegrees(-90, 0, 0);
const UP_AND_BACK = Quaternion.fromEulerDegrees(-130, 0, 0);
const LOW_AND_BACK = Quaternion.fromEulerDegrees(-175, 0, 0);
const JUMP_UP_AND_BACK = Quaternion.fromEulerDegrees(-140, 0, 0);
// s: a step's lump's life; a jump's and a landing's longer, as is the ring's, whose lumps hold whole for longer
const LUMP_LIFE = 0.2;
const JUMP_LUMP_LIFE = 0.3;
const RING_LUMP_LIFE = 0.24;
// The dust's and the ring's lump: a lit lump of dust over its life, a sprite sheet of DUST_FRAMES frames that
// tools/textures.ts bakes from its mesh, one sheet for each of DUST_SIDES sides of the lump. It grows, holds, shrinks
// and melts away within its square, so a lump keeps its shape to its end, which the SDK's linear colour and size over a
// particle's life cannot give it. A sheet's frame follows a particle's age alone, so every lump of a burst shows the
// same side, as lumps all turned the same way do; each emitter of a pool shows its own side and rolls its lumps its own
// way (BurstEmitters, ROLL_ARC).
export const DUST_SHEET = { tilesX: 4, tilesY: 2 } as const;
export const DUST_FRAMES = DUST_SHEET.tilesX * DUST_SHEET.tilesY;
export const DUST_SIDES = 4;
// the sheet of a side of the lump, any whole number of sides round from the first
export const dustSheet = (side: number) => `assets/textures/dust-${side % DUST_SIDES}.png`;
// The ring's lump holds whole for longer, then melts away quickly, on a sheet of its own for each of RING_SIDES sides.
export const RING_SIDES = 2;
export const ringSheet = (side: number) => `assets/textures/ring-${side % RING_SIDES}.png`;
// a lump that lives `lifetime` s, playing a sheet once over its life
const lump = (lifetime: number, sheet = dustSheet) => ({
  lifetime,
  texture: { src: sheet(0) },
  spriteSheet: { tilesX: DUST_SHEET.tilesX, tilesY: DUST_SHEET.tilesY, framesPerSecond: DUST_FRAMES / lifetime },
});
// the dust's: white, turning light blue as it goes
const DUST_COLOUR = { start: Color4.White(), end: Color4.create(0.94, 0.97, 1, 1) };

// A walking step's puff of dust: two lumps that always come, and two more at even odds each, unlike in size. Thrown
// across a wide cone about UP_AND_BACK, from a disc wider than a foot, slow to quick, they part as they go: some rise
// to the shin and the knee, some skim back along the ground, left where they were thrown.
const DUST_PARTICLES: PBParticleSystem = {
  rate: 0,
  loop: false,
  maxParticles: 4,
  initialSize: { start: 0.22, end: 0.29 },
  initialVelocitySpeed: { start: 1.5, end: 3.4 },
  colorOverTime: DUST_COLOUR,
  ...lump(LUMP_LIFE),
  blendMode: PBParticleSystem_BlendMode.PSB_ALPHA,
  simulationSpace: PBParticleSystem_SimulationSpace.PSS_WORLD,
  shape: { $case: 'cone', cone: { angle: 45, radius: 0.15 } },
  bursts: { values: [{ time: 0, count: 2 }, ...[1, 2].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
};

// A jump's and a landing's puff: two lumps and a third at even odds, unlike in size, thrown faster than a step's across
// a wider cone and living longer, so one rises to the knee while another skims back along the ground, clear of the feet
// the avatar leaves from or lands on.
const JUMP_DUST_PARTICLES: PBParticleSystem = {
  ...DUST_PARTICLES,
  ...lump(JUMP_LUMP_LIFE),
  maxParticles: 3,
  initialSize: { start: 0.19, end: 0.29 },
  initialVelocitySpeed: { start: 2, end: 3 },
  shape: { $case: 'cone', cone: { angle: 50, radius: 0.15 } },
  bursts: { values: [{ time: 0, count: 2 }, { time: 0, count: 1, probability: 0.5 }] },
};

// An air jump's ring: a dozen lumps, smaller and larger, thrown out at one speed from a disc, the outer ones level,
// white to the end (no colour over their life). Few enough and unlike enough in size to read one by one as the ring
// widens, and whole for most of their life (ringSheet), so the ring stays a ring of lumps until it melts away.
const RING_PARTICLES: PBParticleSystem = {
  ...DUST_PARTICLES,
  ...lump(RING_LUMP_LIFE, ringSheet),
  colorOverTime: undefined,
  maxParticles: 12,
  initialSize: { start: 0.28, end: 0.44 },
  initialVelocitySpeed: { start: 2.4, end: 2.4 },
  shape: { $case: 'cone', cone: { angle: 90, radius: 0.2 } },
  bursts: { values: [{ time: 0, count: 12 }] },
};

// The slots that hold every burst of `lifetime` s for events at least `interval` s apart, on ticks of any length up to
// `tick` s. A burst's slot stops on the first tick its particles are gone, less than a tick after their lifetime, and is
// armed again on the tick STOPPED_TICKS ticks after that: the ticks it waits on end less than its lifetime and
// STOPPED_TICKS ticks after its play, and an event comes on a tick. An event finds the slot of the one that many slots
// before it armed again once that many intervals reach that far.
export function slotsFor(lifetime: number, interval: number, tick: number): number {
  return Math.ceil((lifetime + STOPPED_TICKS * tick) / interval);
}

// s: the longest tick on which no jump's or landing's puff is dropped. Longer ticks may drop one.
export const DUST_TICK = 0.1;
// A jump's and a landing's puff, from one pool for both: jumps come at most once a DUST_INTERVAL, as do landings, and
// the pool holds the slots of each.
export const DUST: BurstEffect = {
  particles: JUMP_DUST_PARTICLES,
  rotation: JUMP_UP_AND_BACK,
  sheet: dustSheet,
  poolSize: 2 * slotsFor(JUMP_DUST_PARTICLES.lifetime!, DUST_INTERVAL, DUST_TICK),
};
// Air jumps come as close as AIR_JUMP_COOLDOWN apart by the model's clock, though an airtime has one: ground that meets
// the avatar while an air jump holds its height ends the airtime before the launch, and once the avatar walks off an
// edge the next air jump may start as the cooldown ends. The model steps within a tick, so a ring plays less than a tick
// after its press, and the ring n rings on plays at least n cooldowns less a tick later: slotsFor holds them as rings a
// tick longer, on ticks up to MAX_TICK_TIME, the longest the scene runs. The slots take turns, and a whole number of rounds
// of the ring's sides keeps one ring after another on another side.
export const RING: BurstEffect = {
  particles: RING_PARTICLES,
  rotation: UP,
  sheet: ringSheet,
  poolSize: RING_SIDES * Math.ceil(
    slotsFor(RING_PARTICLES.lifetime! + MAX_TICK_TIME, AIR_JUMP_COOLDOWN, MAX_TICK_TIME) / RING_SIDES,
  ),
};
// A walking step's puff, from two emitters on each foot; a jogging step's and a running step's, each from two more. The
// steps the dust takes (StepsAhead) come at least the gait's interval apart, less the ticks it takes them early or a
// step its sound catches up, and the feet take turns, but a step the interval holds back may leave the same foot on
// two steps in a row (a clip a scene speeds up): two emitters on each foot hold every puff of a gait while a puff holds
// its slot less than two intervals less a few ticks. A puff that finds both of its foot's emitters busy is dropped.
export const FOOT_DUST: BurstEffect = { particles: DUST_PARTICLES, rotation: UP_AND_BACK, poolSize: 2, sheet: dustSheet };
// A running step's puff: two lumps and a third at even odds, unlike in size, kicked back faster and low along the
// ground, so they trail behind the avatar no higher than the shin.
export const RUN_DUST: BurstEffect = {
  ...FOOT_DUST,
  rotation: LOW_AND_BACK,
  particles: {
    ...DUST_PARTICLES,
    maxParticles: 3,
    initialSize: { start: 0.215, end: 0.31 },
    initialVelocitySpeed: { start: 3, end: 4 },
    shape: { $case: 'cone', cone: { angle: 15, radius: 0.12 } },
    bursts: { values: [{ time: 0, count: 2 }, { time: 0, count: 1, probability: 0.5 }] },
  },
};
// A jogging step's puff: the run's, a lump that always comes and two more at even odds each, kicked back slower, its
// lumps no larger than a walking step's.
export const JOG_DUST: BurstEffect = {
  ...RUN_DUST,
  particles: {
    ...RUN_DUST.particles,
    initialSize: { start: 0.2, end: 0.245 },
    initialVelocitySpeed: { start: 2, end: 3 },
    bursts: { values: [{ time: 0, count: 1 }, ...[1, 2].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
  },
};
// m: a footstep's puff starts at most this far below the foot's bone, at the sole: on the ground under a planted foot.
export const ANKLE_HEIGHT = 0.1;

// The footstep dust: emitters on each foot for each gait, under an entity the engine attaches to the foot's bone. A
// step puffs at the foot its mark names (sounds.ts). The engine writes each attached entity's pose back from the
// player's last frame: its position from the player's, not turned into the player's facing, and its rotation from the
// player's. An emitter on a bone moves and turns with it, so each burst sets its emitter down to the sole and turns it
// from the foot's rotation to its effect's from the player's.
export class FootDust implements FeetEmitter {
  // the attached entities, left and right
  readonly feet: Entity[] = [];
  // each gait's puff and its emitters, left and right
  private readonly gaits: Record<StepGait, { effect: BurstEffect; emitters: BurstEmitters[] }> = {
    walk: FootDust.gait(FOOT_DUST), jog: FootDust.gait(JOG_DUST), run: FootDust.gait(RUN_DUST),
  };

  private static gait(effect: BurstEffect) {
    return { effect, emitters: [new BurstEmitters(effect), new BurstEmitters(effect)] };
  }

  init() {
    [AvatarAnchorPointType.AAPT_LEFT_FOOT, AvatarAnchorPointType.AAPT_RIGHT_FOOT].forEach((anchorPointId, i) => {
      const foot = engine.addEntity();
      AvatarAttach.create(foot, { anchorPointId });
      this.feet.push(foot);
      // the two feet show the lump from opposite sides, and each gait from a side the one before it does not; the feet
      // take turns, so a gait's emitters on both feet take the rolls of one set, the left foot's first
      Object.values(this.gaits).forEach(({ effect, emitters }, g) =>
        emitters[i].init(foot, 2 * i + g, { first: i, step: 2, of: 2 * effect.poolSize }));
    });
  }

  tick(now: number) {
    for (const { emitters } of Object.values(this.gaits)) for (const emitter of emitters) emitter.tick(now);
  }

  burst(now: number, gait: StepGait, foot: Foot): boolean {
    const i = foot === 'right' ? 1 : 0;
    const pose = Transform.getOrNull(this.feet[i]);
    const { effect, emitters } = this.gaits[gait];
    return emitters[i].burst(now, pose ? underFoot(pose, effect.rotation) : undefined);
  }
}

// The emitter's place on a foot's bone posed at `bone` (from the player, whose rotation is a heading): down to the
// sole, at most ANKLE_HEIGHT below the bone and not below the player's feet, and turned from the bone's rotation to
// `rotation` from the player's.
function underFoot(bone: Place, rotation: Quaternion.ReadonlyQuaternion): Place {
  const r = bone.rotation;
  const inverse = Quaternion.create(-r.x, -r.y, -r.z, r.w);
  const drop = Math.min(Math.max(bone.position.y, 0), ANKLE_HEIGHT);
  return {
    position: Vector3.rotate(Vector3.create(0, -drop, 0), inverse),
    rotation: Quaternion.multiply(inverse, rotation),
  };
}

export type Wind = {
  update(gliding: boolean, horizontalSpeed: number): void;
};

// The glide on a tick: whether the avatar glides, and its speed across the ground in m/s.
export type Glide = { gliding: boolean; horizontalSpeed: number };

// The gait of a step's clip.
const stepGait = (src: string): StepGait => (src === LOCOMOTION.run ? 'run' : src === LOCOMOTION.jog ? 'jog' : 'walk');

export class LocomotionVfx {
  private lastJumpDust = -Infinity;
  private lastLandingDust = -Infinity;

  constructor(
    private readonly dust: Emitter, private readonly ring: Emitter, private readonly feet: FeetEmitter,
    private readonly wind: Wind,
  ) {}

  // A tick at `now` s: its events, the steps the footstep dust takes on it (StepsAhead) and the glide.
  update(now: number, events: MovementEvents, steps: readonly Footstep[], glide: Glide) {
    this.dust.tick(now);
    this.ring.tick(now);
    this.feet.tick(now);
    this.wind.update(glide.gliding, glide.horizontalSpeed);
    // every step taken puffs: StepsAhead holds them apart
    for (const step of steps) this.feet.burst(now, stepGait(step.src), step.foot);
    if (events.jump && now - this.lastJumpDust >= DUST_INTERVAL && this.dust.burst(now)) {
      this.lastJumpDust = now;
    }
    if (events.landing && now - this.lastLandingDust >= DUST_INTERVAL && this.dust.burst(now)) {
      this.lastLandingDust = now;
    }
    if (events.airJump) this.ring.burst(now);
  }
}

// The footsteps the dust puffs for: the steps the sounds hear (sounds.ts), each taken sooner by the clip's playback of
// up to STEP_LEAD frames. A tick reads the engine's report of a frame, and a burst it writes shows STEP_LEAD frames
// after that report, so a step heard on the tick its clip crosses a mark would puff that long after the foot landed, a
// long way behind a running avatar. A tick here takes every step whose mark the clip reaches by the frame its burst
// shows on, at the pace it played since the last report, so a burst shows about as the foot lands. The frames to come
// count as long as the last one, up to LEAD_FRAME: a longer tick is a hitch or a frame rate too low to lead by, and a
// lead it stretched would take a step long before its foot lands. It holds the steps apart as the sounds do: each
// gait's least time between the marks, none in the air or in a creep. A step comes here before its sound by up to
// STEP_LEAD × LEAD_FRAME s and the frame over which the sounds may hear it late, or with it. A step the sounds hear is
// the one taken for its foot to land within half the gait's least time of it, on whichever clip took it: a clip that
// changes before the foot lands moves the landing, and that step may have come up to that much sooner still. A step the
// sounds hear that none was taken for (a clip that changes under the step takes the step of the clip it leaves, and
// holds the next one back) is taken on the tick its sound plays, unless a step was taken less than half the gait's
// least time before.
export const STEP_LEAD = 2;
// s: the longest frame the lead counts on
export const LEAD_FRAME = 0.1;
// A step taken: its clip, its foot and the time (s, the scene's clock) it lands.
type Taken = Footstep & { time: number };
export class StepsAhead {
  private src: string | undefined = undefined;
  // s into the clip: the last report's playback time, and how far past it the marks are taken
  private last = 0;
  private taken = 0;
  // s, the scene's clock: the time the last step taken lands
  private stepTime = -Infinity;
  // the steps taken that the sounds have not heard yet, oldest first, and the clock when the last step was taken
  private unheard: Taken[] = [];
  private takenAt = -Infinity;

  // The steps to puff on a tick, with the step the sounds `heard` on it and the time (s) its foot landed.
  update(t: SoundTick, heard: Footstep | undefined, heardTime = t.time): Footstep[] {
    const steps: Footstep[] = [];
    if (heard !== undefined) {
      // the step taken for the mark heard: of its foot, landing within half the gait's least time of it, on whichever
      // clip took it (a clip that changes between the step taken and its sound still lands that foot)
      const near = STEPS[t.gait].interval / 2;
      const same = this.unheard.find((s) => s.foot === heard.foot && Math.abs(s.time - heardTime) < near);
      if (same === undefined && t.time - this.takenAt >= near) {
        steps.push(heard);
        this.takenAt = t.time;
        this.stepTime = Math.max(this.stepTime, heardTime);
      }
      // the steps that land before the one heard will not be heard
      const heardAt = same?.time ?? heardTime - near;
      this.unheard = this.unheard.filter((s) => s.time > heardAt);
    }
    for (const { src, foot, time } of this.ahead(t)) {
      steps.push({ src, foot });
      this.unheard.push({ src, foot, time });
      this.takenAt = t.time;
    }
    return steps;
  }

  private ahead(t: SoundTick): Taken[] {
    const marks = t.pose.scene === 'locomotion' ? STEP_MARKS[t.locomotion.src] : undefined;
    if (marks === undefined) return [];
    const { locomotion: { src }, start = 0, played } = t;
    if (played === undefined || played.src !== src || this.src !== src) {
      // a clip starts: its marks count from where it starts
      this.src = src;
      this.last = played?.src === src ? played.playbackTime : start;
      this.taken = 0;
      return [];
    }
    const { playbackTime: cur, duration, speed } = played;
    const last = this.last;
    this.last = cur;
    // the playback since the last report: forward, across the loop, or none when it went back
    const wrapped = cur < last && last - cur > duration / 2;
    const advance = wrapped ? cur + duration - last : cur - last;
    if (advance <= 0) {
      if (advance < 0) this.taken = 0;
      return [];
    }
    const lead = STEP_LEAD * Math.min(advance, LEAD_FRAME * Math.max(speed, 0));
    // from the last report's playback, how far the marks are taken and how far the clip reaches by the frame the bursts
    // show on: a slower pace may reach less far than the last tick took the marks, and they stay taken that far
    const from = this.taken;
    const to = advance + lead;
    if (to <= from) {
      this.taken = from - advance;
      return [];
    }
    this.taken = lead;
    if (t.jumpingOrFalling || t.moveBlend <= STEP_MOVE_BLEND) return [];
    const steps: Taken[] = [];
    for (const { mark, at } of marksBetween(last + from, last + to, duration, marks)) {
      // the time the foot lands, from the report's: the playback to the mark at the clip's speed
      const time = speed > 0 ? t.time + (at - last - advance) / speed : t.time;
      if (time - this.stepTime < STEPS[t.gait].interval) continue;
      this.stepTime = time;
      steps.push({ src, foot: MARK_FEET[mark], time });
    }
    return steps;
  }
}

// The marks (s into a looping clip of `duration` s) the clip crosses playing forward from `from` to `to`, both counted
// from its start through as many loops as they span: each mark's index in `marks` and its time so counted, in order.
function marksBetween(from: number, to: number, duration: number, marks: number[]): { mark: number; at: number }[] {
  const crossed: { mark: number; at: number }[] = [];
  if (!(duration > 0)) return crossed;
  for (let loop = Math.floor(from / duration); loop * duration < to; loop++) {
    marks.forEach((m, mark) => {
      const at = loop * duration + m;
      if (at > from && at <= to) crossed.push({ mark, at });
    });
  }
  return crossed;
}

// A tick's sounds, then its effects, both at the sounds' clock: the dust and the ring take the jump, the air jump and
// the landing the sounds heard on this tick, so they play with their sounds, and the footstep dust the steps `steps`
// takes. The clips the sounds play on the tick.
export function soundsThenEffects(
  sounds: AvatarSounds, steps: StepsAhead, vfx: Pick<LocomotionVfx, 'update'>, t: SoundTick, glide: Glide,
): string[] {
  const clips = sounds.update(t);
  const events = { jump: sounds.heardJump, airJump: sounds.heardAirJump, landing: sounds.heardLanding };
  vfx.update(t.time, events, steps.update(t, sounds.heardStep, sounds.stepTime), glide);
  return clips;
}

// ---------------------------------------------------------------- glider wind

// m/s: the glider throws wind while it glides faster than this across the ground.
const GLIDER_WIND_SPEED = 1;

// The glider's wind: thin streaks behind its wing, each a particle turned along its travel (`faceTravelDirection`)
// with a streak texture that tools/textures.ts bakes. Two emitters, one each side, throw them back and out from the
// wing's line, so they fan out to the sides. The emitters hang under an entity attached to the avatar and simulate
// there (local space), so the streaks move with it. A streak grows back from its front end as it drifts back, and
// fades as it goes.
export const GLIDER_WIND = {
  // streaks a second, both sides together
  rate: 4,
  // s: a streak's life
  life: 1.6,
  // m: the wing's height above the feet in the glide clips
  wing: 2.6,
  // m: each side's emitter out from the middle, and behind the wing
  side: 1,
  behind: 0.75,
  // m: across an emitter's disc, which the emitter flattens to `flat` of it up and down
  spread: 0.75,
  flat: 0.6,
  // degrees: each side's turn out, and the spread of its streaks about it
  out: 30,
  fan: 12,
  // m: a streak's length at its end, which it grows to from `grow` of it
  length: [2.9, 3.3],
  grow: 0.75,
} as const;
// m/s: a streak drifts back as far as it grows, so its front end stays where it started
const WIND_DRIFT = ((1 - GLIDER_WIND.grow) * (GLIDER_WIND.length[0] + GLIDER_WIND.length[1])) / 4 / GLIDER_WIND.life;
const STREAK = { src: 'assets/textures/streak.png' };

// A side's streaks: the first as the wind starts, then at the side's share of the rate.
export const WIND_PARTICLES: PBParticleSystem = {
  loop: true,
  rate: GLIDER_WIND.rate / 2,
  bursts: { values: [{ time: 0, count: 1 }] },
  maxParticles: Math.ceil((GLIDER_WIND.rate / 2) * GLIDER_WIND.life) + 1,
  lifetime: GLIDER_WIND.life,
  initialSize: { start: GLIDER_WIND.length[0], end: GLIDER_WIND.length[1] },
  sizeOverTime: { start: GLIDER_WIND.grow, end: 1 },
  initialVelocitySpeed: { start: WIND_DRIFT, end: WIND_DRIFT },
  colorOverTime: { start: Color4.White(), end: Color4.create(1, 1, 1, 0) },
  texture: STREAK,
  faceTravelDirection: true,
  blendMode: PBParticleSystem_BlendMode.PSB_ALPHA,
  simulationSpace: PBParticleSystem_SimulationSpace.PSS_LOCAL,
  shape: { $case: 'cone', cone: { angle: GLIDER_WIND.fan, radius: GLIDER_WIND.spread } },
};

// The emitters wait stopped and play while the avatar glides; they emit while it glides faster than
// GLIDER_WIND_SPEED across the ground, so a glide too slow for the wind starts no streak but lets those started live
// on. When the glider closes they stop, and the engine clears their streaks at once.
export class GliderWind implements Wind {
  readonly emitters: Entity[] = [];
  private gliding = false;
  private blowing = false;

  init() {
    const avatar = engine.addEntity();
    AvatarAttach.create(avatar, { anchorPointId: AvatarAnchorPointType.AAPT_POSITION });
    const { wing, side, behind, out, flat } = GLIDER_WIND;
    for (const x of [-1, 1]) {
      const entity = engine.addEntity();
      // the avatar faces its forward: the emitter faces back, turned out to its side
      Transform.create(entity, {
        parent: avatar,
        position: Vector3.create(x * side, wing, -behind),
        rotation: Quaternion.fromEulerDegrees(0, 180 - x * out, 0),
        scale: Vector3.create(1, flat, 1),
      });
      ParticleSystem.create(entity, { ...WIND_PARTICLES, playbackState: PBParticleSystem_PlaybackState.PS_STOPPED, active: false });
      this.emitters.push(entity);
    }
  }

  update(gliding: boolean, horizontalSpeed: number) {
    const blowing = gliding && horizontalSpeed > GLIDER_WIND_SPEED;
    if (gliding === this.gliding && blowing === this.blowing) return;
    this.gliding = gliding;
    this.blowing = blowing;
    for (const entity of this.emitters) {
      const particles = ParticleSystem.getMutable(entity);
      particles.playbackState = gliding ? PBParticleSystem_PlaybackState.PS_PLAYING : PBParticleSystem_PlaybackState.PS_STOPPED;
      particles.active = blowing;
    }
  }
}

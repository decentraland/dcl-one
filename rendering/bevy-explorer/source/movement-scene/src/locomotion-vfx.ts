// The local player's locomotion effects: dust where a jump leaves the ground and where a fall lands, a ring where an
// air jump starts, dust at the foot of each footstep, and the glider's wind. The dust and the ring play on the jumps,
// air jumps, landings and steps the scene's sounds hear (sounds.ts). The scene draws them all with the SDK's
// ParticleSystem, from a fixed set of emitters that cost nothing while they wait.
import {
  AvatarAnchorPointType, AvatarAttach, engine, Entity, ParticleSystem, PBParticleSystem, PBParticleSystem_BlendMode,
  PBParticleSystem_PlaybackState, PBParticleSystem_SimulationSpace, Transform,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import { LOCOMOTION } from './character-animator'
import { AIR_JUMP_COOLDOWN, MAX_TICK_TIME } from './constants'
import { type AvatarSounds, type Foot, type Footstep, type SoundTick } from './sounds'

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

// The footstep dust: a burst at the `foot` that comes down, the run's puff when `run`.
type FeetEmitter = {
  tick(now: number): void;
  burst(now: number, run: boolean, foot: Foot): boolean;
};

// An emitter's position and rotation from its parent.
type Place = { position: Vector3.ReadonlyVector3; rotation: Quaternion.ReadonlyQuaternion };

type BurstEffect = {
  particles: PBParticleSystem; // a one-shot burst, simulated in world space
  rotation: Quaternion.ReadonlyQuaternion; // of the emitter
  poolSize: number;
};

// A pool of entities that play one burst effect where their parent is. The emitters are children of the entity they
// follow, at its origin, so the engine places each burst where that entity is on the frame it plays: a position the
// scene wrote would be the player's position from its last report, a frame or more behind a moving avatar. The
// particles stay where they were thrown (world space). Each emitter shows the dust's lump from its own side (its
// sheet, dustSheet), and the emitters take turns, so one puff after another shows the lump from another side.
export class BurstEmitters implements Emitter {
  private readonly pool: BurstPool;
  private readonly entities: Entity[] = [];

  constructor(private readonly effect: BurstEffect) {
    this.pool = new BurstPool(effect.poolSize, effect.particles.lifetime ?? 0);
  }

  // `parent`: the entity the emitters follow; the player's entity has its origin at the feet, under the centre.
  // `side`: the first emitter's side of the lump, the next one's the side after it.
  init(parent: Entity, side = 0) {
    for (let i = 0; i < this.effect.poolSize; i++) {
      const entity = engine.addEntity();
      Transform.create(entity, { parent, rotation: this.effect.rotation });
      ParticleSystem.create(entity, {
        ...this.effect.particles,
        texture: { src: dustSheet(side + i) },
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
// leans back over the avatar's back, so the dust rises and trails behind it.
const UP = Quaternion.fromEulerDegrees(-90, 0, 0);
const UP_AND_BACK = Quaternion.fromEulerDegrees(-110, 0, 0);
// a jump's and a landing's dust: thrown up more steeply and faster than a step's
const UP_AND_A_LITTLE_BACK = Quaternion.fromEulerDegrees(-100, 0, 0);
// s: a lump's life; the ring's, as long as the reference's ring shows
const LUMP_LIFE = 0.2;
const RING_LUMP_LIFE = 0.24;
// The dust's and the ring's lump: the reference client's lit lump of dust over its life, a sprite sheet of DUST_FRAMES
// frames that tools/textures.ts bakes from its mesh, one sheet for each of DUST_SIDES sides of the lump. It grows,
// holds, shrinks and melts away within its square, so a lump keeps its shape to its end, which the SDK's linear colour
// and size over a particle's life cannot give it. A sheet's frame follows a particle's age alone, so every lump of a burst shows the
// same side, as the reference client's lumps, all turned the same way, do; each emitter of a pool shows its own side
// (BurstEmitters). The engine turns a camera-facing particle to the camera alone, so the lumps take no rotation.
export const DUST_SHEET = { tilesX: 4, tilesY: 2 } as const;
export const DUST_FRAMES = DUST_SHEET.tilesX * DUST_SHEET.tilesY;
export const DUST_SIDES = 4;
// the sheet of a side of the lump, any whole number of sides round from the first
export const dustSheet = (side: number) => `assets/textures/dust-${side % DUST_SIDES}.png`;
// a lump that lives `lifetime` s, playing the sheet once over its life
const lump = (lifetime: number) => ({
  lifetime,
  texture: { src: dustSheet(0) },
  spriteSheet: { tilesX: DUST_SHEET.tilesX, tilesY: DUST_SHEET.tilesY, framesPerSecond: DUST_FRAMES / lifetime },
});
// the dust's: white, turning light blue as it goes
const DUST_COLOUR = { start: Color4.White(), end: Color4.create(0.94, 0.97, 1, 1) };

// A puff of dust: a lump that always comes, and two more at even odds each, all near one size. Thrown along
// UP_AND_BACK, slow to quick, they rise a little from the feet and drift back behind the avatar, left where they were
// thrown.
const DUST_PARTICLES: PBParticleSystem = {
  rate: 0,
  loop: false,
  maxParticles: 3,
  initialSize: { start: 0.215, end: 0.245 },
  initialVelocitySpeed: { start: 0.4, end: 1.8 },
  colorOverTime: DUST_COLOUR,
  ...lump(LUMP_LIFE),
  blendMode: PBParticleSystem_BlendMode.PSB_ALPHA,
  simulationSpace: PBParticleSystem_SimulationSpace.PSS_WORLD,
  shape: { $case: 'cone', cone: { angle: 25, radius: 0.1 } },
  bursts: { values: [{ time: 0, count: 1 }, ...[1, 2].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
};

// A jump's and a landing's puff: the step's lumps a little larger, thrown up faster, so they rise clear of the feet
// the avatar leaves from or lands on.
const JUMP_DUST_PARTICLES: PBParticleSystem = {
  ...DUST_PARTICLES, initialSize: { start: 0.24, end: 0.28 }, initialVelocitySpeed: { start: 1.5, end: 3 },
};

// An air jump's ring: a dozen lumps, small to large, thrown out at one speed from a disc, the outer ones level, white to
// the end (no colour over their life). Few enough and unlike enough in size to read one by one as the ring widens.
const RING_PARTICLES: PBParticleSystem = {
  ...DUST_PARTICLES,
  ...lump(RING_LUMP_LIFE),
  colorOverTime: undefined,
  maxParticles: 12,
  initialSize: { start: 0.2, end: 0.44 },
  initialVelocitySpeed: { start: 3, end: 3 },
  shape: { $case: 'cone', cone: { angle: 90, radius: 0.3 } },
  bursts: { values: [{ time: 0, count: 12 }] },
};

// The slots that hold every burst of `lifetime` s for events at least `interval` s apart, on ticks of any length up to
// `tick` s. A burst holds its slot from its play to the first tick its particles are gone, less than a tick after their
// lifetime, then STOPPED_TICKS ticks more: less than its lifetime and STOPPED_TICKS + 1 ticks. An event finds the slot
// of the one that many slots before it armed again once that hold is at most that many intervals.
export function slotsFor(lifetime: number, interval: number, tick: number): number {
  return Math.ceil((lifetime + (STOPPED_TICKS + 1) * tick) / interval);
}

// s: the longest tick on which no jump's or landing's puff is dropped. Longer ticks may drop one.
export const DUST_TICK = 0.1;
// A jump's and a landing's puff, from one pool for both: jumps come at most once a DUST_INTERVAL, as do landings, and
// the pool holds the slots of each.
export const DUST: BurstEffect = {
  particles: JUMP_DUST_PARTICLES,
  rotation: UP_AND_A_LITTLE_BACK,
  poolSize: 2 * slotsFor(JUMP_DUST_PARTICLES.lifetime!, DUST_INTERVAL, DUST_TICK),
};
// Air jumps come at least AIR_JUMP_COOLDOWN apart, on ticks up to MAX_TICK_TIME, the longest the scene runs.
export const RING: BurstEffect = {
  particles: RING_PARTICLES,
  rotation: UP,
  poolSize: slotsFor(RING_PARTICLES.lifetime!, AIR_JUMP_COOLDOWN, MAX_TICK_TIME),
};
// A walking or jogging step's puff, from two emitters on each foot; a running step's, from two more. A step puffs as
// its sound plays (sounds.ts), so the steps' marks come at least the gait's interval apart and are heard up to a tick
// closer, and the feet take turns, but a step the interval holds back may leave the same foot on two steps in a row (a
// clip a scene speeds up): two emitters on each foot hold every puff of a gait while a puff holds its slot less than
// two intervals less two ticks. A puff that finds both of its foot's emitters busy is dropped.
export const FOOT_DUST: BurstEffect = { particles: DUST_PARTICLES, rotation: UP_AND_BACK, poolSize: 2 };
// A running step's puff: the walk's with lumps up to a quarter larger.
export const RUN_DUST: BurstEffect = {
  ...FOOT_DUST,
  particles: {
    ...DUST_PARTICLES,
    maxParticles: 3,
    initialSize: { start: 0.215, end: 0.31 },
    bursts: { values: [{ time: 0, count: 1 }, ...[1, 2].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
  },
};
// m: a footstep's puff starts at most this far below the foot's bone, at the sole: on the ground under a planted foot.
export const ANKLE_HEIGHT = 0.1;

// The footstep dust: emitters on each foot, the walk's and the jog's and the run's, under an entity the engine attaches
// to the foot's bone. A step puffs at the foot its mark names (sounds.ts). The engine writes each attached entity's
// pose back from the player's last frame: its position from the player's, not turned into the player's facing, and its
// rotation from the player's. An emitter on a bone moves and turns with it, so each burst sets its emitter down to the
// sole and turns it from the foot's rotation to UP_AND_BACK from the player's.
export class FootDust implements FeetEmitter {
  // the attached entities, left and right
  readonly feet: Entity[] = [];
  // the walk's and the jog's, left and right
  private readonly emitters = [new BurstEmitters(FOOT_DUST), new BurstEmitters(FOOT_DUST)];
  // the run's, left and right
  private readonly runEmitters = [new BurstEmitters(RUN_DUST), new BurstEmitters(RUN_DUST)];

  init() {
    [AvatarAnchorPointType.AAPT_LEFT_FOOT, AvatarAnchorPointType.AAPT_RIGHT_FOOT].forEach((anchorPointId, i) => {
      const foot = engine.addEntity();
      AvatarAttach.create(foot, { anchorPointId });
      this.feet.push(foot);
      // the two feet show the lump from opposite sides, and the run's from the other foot's
      this.emitters[i].init(foot, 2 * i);
      this.runEmitters[i].init(foot, 2 - 2 * i);
    });
  }

  tick(now: number) {
    for (const emitter of [...this.emitters, ...this.runEmitters]) emitter.tick(now);
  }

  burst(now: number, run: boolean, foot: Foot): boolean {
    const i = foot === 'right' ? 1 : 0;
    const pose = Transform.getOrNull(this.feet[i]);
    return (run ? this.runEmitters : this.emitters)[i].burst(now, pose ? underFoot(pose) : undefined);
  }
}

// The emitter's place on a foot's bone posed at `bone` (from the player, whose rotation is a heading): down to the sole,
// at most ANKLE_HEIGHT below the bone and not below the player's feet, and turned from the bone's rotation to
// UP_AND_BACK.
function underFoot(bone: Place): Place {
  const r = bone.rotation;
  const inverse = Quaternion.create(-r.x, -r.y, -r.z, r.w);
  const drop = Math.min(Math.max(bone.position.y, 0), ANKLE_HEIGHT);
  return {
    position: Vector3.rotate(Vector3.create(0, -drop, 0), inverse),
    rotation: Quaternion.multiply(inverse, FOOT_DUST.rotation),
  };
}

export type Wind = {
  update(gliding: boolean, horizontalSpeed: number): void;
};

// The glide on a tick: whether the avatar glides, and its speed across the ground in m/s.
export type Glide = { gliding: boolean; horizontalSpeed: number };

export class LocomotionVfx {
  private lastJumpDust = -Infinity;
  private lastLandingDust = -Infinity;

  constructor(
    private readonly dust: Emitter, private readonly ring: Emitter, private readonly feet: FeetEmitter,
    private readonly wind: Wind,
  ) {}

  // A tick at `now` s: its events, the step its sounds play (sounds.ts) and the glide.
  update(now: number, events: MovementEvents, step: Footstep | undefined, glide: Glide) {
    this.dust.tick(now);
    this.ring.tick(now);
    this.feet.tick(now);
    this.wind.update(glide.gliding, glide.horizontalSpeed);
    // every step the sounds hear puffs: their interval holds the steps apart
    if (step !== undefined) this.feet.burst(now, step.src === LOCOMOTION.run, step.foot);
    if (events.jump && now - this.lastJumpDust >= DUST_INTERVAL && this.dust.burst(now)) {
      this.lastJumpDust = now;
    }
    if (events.landing && now - this.lastLandingDust >= DUST_INTERVAL && this.dust.burst(now)) {
      this.lastLandingDust = now;
    }
    if (events.airJump) this.ring.burst(now);
  }
}

// A tick's sounds, then its effects, both at the sounds' clock: the dust and the ring take the jump, the air jump, the
// landing and the footstep the sounds heard on this tick, so they play with their sounds. The clips the sounds play on
// the tick.
export function soundsThenEffects(
  sounds: AvatarSounds, vfx: Pick<LocomotionVfx, 'update'>, t: SoundTick, glide: Glide,
): string[] {
  const clips = sounds.update(t);
  const events = { jump: sounds.heardJump, airJump: sounds.heardAirJump, landing: sounds.heardLanding };
  vfx.update(t.time, events, sounds.heardStep, glide);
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
  behind: 1.75,
  // m: across an emitter's disc, which the emitter flattens to `flat` of it up and down
  spread: 0.75,
  flat: 0.2,
  // degrees: each side's turn out, and the spread of its streaks about it
  out: 30,
  fan: 8,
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

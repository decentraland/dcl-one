// The local player's locomotion effects: dust where a jump leaves the ground and where a fall lands, a ring where an
// air jump starts, dust at the foot of each footstep, and the glider's wind. The scene finds the events in
// its own movement model and draws the dust and the ring with the SDK's ParticleSystem and the wind with tweened boxes,
// from a fixed set of emitters and boxes that cost nothing while they wait.
import {
  AvatarAnchorPointType, AvatarAttach, AvatarMovementInfo, EasingFunction, engine, Entity, Material, MeshRenderer, ParticleSystem,
  PBParticleSystem, PBParticleSystem_BlendMode, PBParticleSystem_PlaybackState, PBParticleSystem_SimulationSpace,
  Transform, Tween, VisibilityComponent,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import type { AnimationTick } from './animation-parameters'
import { LOCOMOTION } from './character-animator'
import { AIR_JUMP_COOLDOWN, MAX_TICK_TIME } from './constants'
import { type AvatarSounds, type Foot, type Footstep, LAND_DROP, type SoundTick } from './sounds'

// m: a landing makes its dust only when its fall started more than this above it, so a step off a curb stays quiet:
// the landing sound's drop (sounds.ts).
export const LANDING_EFFECT_DROP = LAND_DROP
// s: the least time between two jump puffs, and between two landing puffs. The ring has none.
export const DUST_INTERVAL = 0.25

// ---------------------------------------------------------------- events

// The movement model's state at the end of a tick, as the effects read it.
export type MovementTick = {
  newJump: boolean; // a jump launched on this tick, from the ground or in the air
  isDoubleJump: boolean; // from an air jump's press until the landing or a glide
  airJumpStart: boolean; // the animator starts an air jump on this tick: at the press, as its clip starts
  airborne: boolean; // a jump rises or the avatar is off the ground
  y: number; // feet height
};

// The tick the detector reads: the animation parameters' tick, the model's air jump flag and the feet height. The
// animator starts an air jump on its Jump trigger with a JumpCount above 1.
export function movementTick(
  { params, newJump, jumpingOrFalling }: AnimationTick, isDoubleJump: boolean, y: number,
): MovementTick {
  const airJumpStart = params.Jump === true && Number(params.JumpCount) > 1;
  return { newJump, isDoubleJump, airJumpStart, airborne: jumpingOrFalling, y };
}

export type MovementEvents = {
  jump: boolean; // a jump leaves the ground
  airJump: boolean; // an air jump starts
  landing: boolean; // the avatar lands from more than LANDING_EFFECT_DROP, as the landing sound does
};

export class MovementEventDetector {
  private wasAirborne = false;
  // the highest feet height since the avatar left the ground
  private top = -Infinity;

  update(t: MovementTick): MovementEvents {
    if (t.airborne) this.top = Math.max(this.top, t.y);
    const landed = this.wasAirborne && !t.airborne;
    this.wasAirborne = t.airborne;
    const drop = this.top - t.y;
    if (landed) this.top = -Infinity;
    return { jump: t.newJump && !t.isDoubleJump, airJump: t.airJumpStart, landing: landed && drop > LANDING_EFFECT_DROP };
  }
}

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

  // An armed slot to play a burst at `now`, or undefined when none is: the burst is dropped.
  claim(now: number): number | undefined {
    const i = this.slots.findIndex((slot) => slot.state === 'armed');
    if (i < 0) return undefined;
    this.slots[i] = { state: 'playing', until: now + this.lifetime, stoppedTicks: 0 };
    return i;
  }
}

export type Emitter = {
  tick(now: number): void;
  burst(now: number): boolean;
};

// The footstep dust: a burst at the `foot` that comes down, the run's puff when `run`.
export type FeetEmitter = {
  tick(now: number): void;
  burst(now: number, run: boolean, foot: Foot): boolean;
};

// An emitter's position and rotation from its parent.
export type Place = { position: Vector3.ReadonlyVector3; rotation: Quaternion.ReadonlyQuaternion };

export type BurstEffect = {
  particles: PBParticleSystem; // a one-shot burst, simulated in world space
  rotation: Quaternion.ReadonlyQuaternion; // of the emitter
  poolSize: number;
};

// A pool of entities that play one burst effect where their parent is. The emitters are children of the entity they
// follow, at its origin, so the engine places each burst where that entity is on the frame it plays: a position the
// scene wrote would be the player's position from its last report, a frame or more behind a moving avatar. The
// particles stay where they were thrown (world space).
export class BurstEmitters implements Emitter {
  private readonly pool: BurstPool;
  private readonly entities: Entity[] = [];

  constructor(private readonly effect: BurstEffect) {
    this.pool = new BurstPool(effect.poolSize, effect.particles.lifetime ?? 0);
  }

  // `parent`: the entity the emitters follow; the player's entity has its origin at the feet, under the centre.
  init(parent: Entity) {
    for (let i = 0; i < this.effect.poolSize; i++) {
      const entity = engine.addEntity();
      Transform.create(entity, { parent, rotation: this.effect.rotation });
      ParticleSystem.create(entity, { ...this.effect.particles, playbackState: PBParticleSystem_PlaybackState.PS_STOPPED });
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
// leans back, 50 degrees above the avatar's back, so the dust rises and trails behind it.
const UP = Quaternion.fromEulerDegrees(-90, 0, 0);
export const UP_AND_BACK = Quaternion.fromEulerDegrees(-130, 0, 0);
// the dust's and the ring's lump: a solid core half its size and a soft edge, still half opaque across three quarters
// of it (tools/textures.ts)
const LUMP = { src: 'assets/textures/lump.png' };
// the ring's: white throughout the particles' lifetime, fading only to 0.6 opaque
const RING_COLOUR = { start: Color4.White(), end: Color4.create(1, 1, 1, 0.6) };
// The dust's: a light grey, 0.85 opaque, turning the same light blue as it fades to 0.4 opaque. Over the ground's grey
// it shows as the grey of a shaded lump, not a white disc.
const DUST_COLOUR = { start: Color4.create(0.77, 0.8, 0.85, 0.85), end: Color4.create(0.43, 0.83, 1, 0.4) };

// A puff of dust: two lumps, and three more at even odds each, of 0.16 to 0.34 m, half opaque across 0.12 to 0.26 m.
// A linear colour cannot hold them and then fade, so they fade to 0.4 opaque and shrink only to 0.6 of their size,
// keeping their shape to the end: three quarters into their life they are still half opaque, at 0.7 of their size.
// They leave at 2 to 3.5 m/s within 20 degrees of the cone's axis, from a disc of 0.1 m, and live 0.2 s: along
// UP_AND_BACK they rise 0.3 to 0.55 m and drift back at about 1.8 m/s, left where they were thrown.
const DUST_PARTICLES: PBParticleSystem = {
  rate: 0,
  loop: false,
  maxParticles: 5,
  lifetime: 0.2,
  initialSize: { start: 0.16, end: 0.34 },
  sizeOverTime: { start: 1, end: 0.6 },
  initialVelocitySpeed: { start: 2, end: 3.5 },
  colorOverTime: DUST_COLOUR,
  texture: LUMP,
  blendMode: PBParticleSystem_BlendMode.PSB_ALPHA,
  simulationSpace: PBParticleSystem_SimulationSpace.PSS_WORLD,
  shape: { $case: 'cone', cone: { angle: 20, radius: 0.1 } },
  bursts: { values: [{ time: 0, count: 2 }, ...[1, 2, 3].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
};

// An air jump's ring: 20 lumps of 0.28 m, half opaque across 0.21 m, thrown out at 2.5 m/s from a disc of 0.2 m, the
// outer ones level, living 0.2 s, white to the end and fading only to 0.6 opaque, and shrinking only to 0.7 of their
// size: the ring is 1.15 m across three quarters into its life, while its lumps are still 0.7 opaque at 0.775 of their
// size, and 1.3 m when they are gone.
const RING_PARTICLES: PBParticleSystem = {
  ...DUST_PARTICLES,
  colorOverTime: RING_COLOUR,
  maxParticles: 20,
  initialSize: { start: 0.28, end: 0.28 },
  sizeOverTime: { start: 1, end: 0.7 },
  initialVelocitySpeed: { start: 2.5, end: 2.5 },
  shape: { $case: 'cone', cone: { angle: 90, radius: 0.2 } },
  bursts: { values: [{ time: 0, count: 20 }] },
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
// A jump's and a landing's puff. Jumps come at most once a DUST_INTERVAL, as do landings, each with slots of its own.
export const DUST: BurstEffect = {
  particles: DUST_PARTICLES,
  rotation: UP_AND_BACK,
  poolSize: 2 * slotsFor(DUST_PARTICLES.lifetime!, DUST_INTERVAL, DUST_TICK),
};
// Air jumps come at least AIR_JUMP_COOLDOWN apart, on ticks up to MAX_TICK_TIME, the longest the scene runs.
export const RING: BurstEffect = {
  particles: RING_PARTICLES,
  rotation: UP,
  poolSize: slotsFor(RING_PARTICLES.lifetime!, AIR_JUMP_COOLDOWN, MAX_TICK_TIME),
};
// A walking or jogging step's puff, the jump's, from two emitters on each foot; a running step's, from two more. A step
// puffs as its sound plays (sounds.ts), so the steps' marks come at least a gait's interval apart (0.25 s running) and
// are heard up to a tick closer, and the feet take turns, but a step the interval holds back may leave the same foot on
// two steps in a row (a clip a scene speeds up): two emitters on each foot hold every puff of a gait while a puff holds
// its slot less than two intervals less two ticks (0.43 s running at 30 fps), for ticks up to 1/15 s. A puff that finds
// both of its foot's emitters busy is dropped.
export const FOOT_DUST: BurstEffect = { ...DUST, poolSize: 2 };
// A running step's puff: the walk's with a lump more always, three lumps and three more at even odds each, and no
// small lumps: 0.22 to 0.34 m, half opaque across 0.165 to 0.255 m, where the walk's start at 0.12 m.
export const RUN_DUST: BurstEffect = {
  ...FOOT_DUST,
  particles: {
    ...DUST_PARTICLES,
    maxParticles: 6,
    initialSize: { start: 0.22, end: 0.34 },
    bursts: { values: [{ time: 0, count: 3 }, ...[1, 2, 3].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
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
      this.emitters[i].init(foot);
      this.runEmitters[i].init(foot);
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
  update(now: number, gliding: boolean, horizontalSpeed: number): void;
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
    this.wind.update(now, glide.gliding, glide.horizontalSpeed);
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

// A tick's sounds, then its effects, both at the sounds' clock: the footstep's dust takes the step the sounds heard on
// this tick, so it plays with that step's sound. The clips the sounds play on the tick.
export function soundsThenEffects(
  sounds: AvatarSounds, vfx: Pick<LocomotionVfx, 'update'>, t: SoundTick, events: MovementEvents, glide: Glide,
): string[] {
  const clips = sounds.update(t);
  vfx.update(t.time, events, sounds.heardStep, glide);
  return clips;
}

// ---------------------------------------------------------------- glider wind

// m/s: the glider throws wind while it glides faster than this across the ground.
export const GLIDER_WIND_SPEED = 1;
// The wing's entity faces back: the streaks grow behind the glider.
const BACK = Quaternion.fromEulerDegrees(0, 180, 0);

// The glider's wind: thin streaks, three a second while the avatar glides faster than GLIDER_WIND_SPEED across the
// ground, three or four at once. Each starts 0.5 to 1 m behind a line 3.5 m across the avatar at the glider's wing,
// 2.6 m above its feet, within 0.2 m of that height, grows back to 3 to 5 m over half its life and thins out over the
// rest, and lives 1.2 to 1.6 s. It moves with the avatar. The streaks fan out: each turns 25 to 35 degrees out to the
// side of the line it starts on, and up or down by up to 7 degrees. When the glider closes, each streak thins out from
// where it is in 0.12 s; a glide too slow for the wind starts none but lets those started live on.
export const GLIDER_RIBBONS = {
  rate: 3,
  // m: the wing's height above the feet in the glide clips
  wing: 2.6,
  // m: the line across the wing the streaks start on
  span: 3.5,
  height: 0.2,
  // m: as thin as the far streaks look; a streak 2 to 3 m from the camera stays a line, not a wide grey band
  width: 0.03,
  length: [3, 5],
  behind: [0.5, 1],
  life: [1.2, 1.6],
  // degrees: a streak's turn out to its side, and up or down
  out: [25, 35],
  tilt: 7,
  // s: a streak's thinning out once the glider closes
  close: 0.12,
  // the most streaks at once: three a second, living up to 1.6 s
  count: 5,
} as const;
// An alpha texture, which the engine loads as sRGB and reads by its linear colour's length: 0 at a streak's ends and
// edges, 0.5 in its middle (tools/textures.ts draws it).
const RIBBON_ALPHA = 'assets/textures/ribbon.png';
const ribbonMaterial = () => ({ diffuseColor: Color4.White(), alphaTexture: Material.Texture.Common({ src: RIBBON_ALPHA }) });

// A streak's Tween runs from `since` to `until` s; its `turn` is its rotation under the wing, for all of its life.
type Streak = {
  entity: Entity; phase: 'waiting' | 'growing' | 'thinning'; since: number; until: number; half: number;
  turn: Quaternion.MutableQuaternion;
};

// A streak is a box on an entity under the wing, with an unlit material and the alpha texture; a waiting streak is
// hidden and has no Tween, so it costs the engine nothing. The engine grows and thins it with a Tween, and writes its
// Transform and the Tween's state back to the scene every frame while it tweens; the scene writes only when a streak
// starts (its Tween and visibility), turns to thinning, thins out as the glider closes, and ends.
export class GliderRibbons implements Wind {
  wing: Entity | undefined;
  readonly streaks: Streak[] = [];
  // streaks due to start, by the rate since the last tick
  private due = 0;
  private last: number | undefined = undefined;

  constructor(private readonly random: () => number = Math.random) {}

  init() {
    const avatar = engine.addEntity();
    AvatarAttach.create(avatar, { anchorPointId: AvatarAnchorPointType.AAPT_POSITION });
    this.wing = engine.addEntity();
    Transform.create(this.wing, { parent: avatar, position: { x: 0, y: GLIDER_RIBBONS.wing, z: 0 }, rotation: BACK });
    for (let i = 0; i < GLIDER_RIBBONS.count; i++) {
      const entity = engine.addEntity();
      Transform.create(entity, { parent: this.wing, scale: Vector3.Zero() });
      MeshRenderer.setBox(entity);
      Material.setBasicMaterial(entity, ribbonMaterial());
      VisibilityComponent.create(entity, { visible: false });
      this.streaks.push({ entity, phase: 'waiting', since: 0, until: 0, half: 0, turn: Quaternion.Identity() });
    }
  }

  update(now: number, gliding: boolean, horizontalSpeed: number) {
    if (this.wing === undefined) return;
    for (const streak of this.streaks) {
      if (streak.phase === 'growing' && now >= streak.until) this.thin(streak, now, streak.half);
      else if (streak.phase === 'thinning' && now >= streak.until) this.end(streak);
      // the glider closes: a streak that would outlive the close thins out now, from where it is
      const ends = streak.phase === 'growing' ? streak.until + streak.half : streak.until;
      if (!gliding && streak.phase !== 'waiting' && ends - now > GLIDER_RIBBONS.close) this.thin(streak, now, GLIDER_RIBBONS.close);
    }
    if (!(gliding && horizontalSpeed > GLIDER_WIND_SPEED)) {
      this.due = 0;
      this.last = undefined;
      return;
    }
    // the first streak starts with the wind
    this.due += this.last === undefined ? 1 : GLIDER_RIBBONS.rate * (now - this.last);
    this.last = now;
    for (; this.due >= 1; this.due -= 1) {
      const streak = this.streaks.find((s) => s.phase === 'waiting');
      if (streak === undefined) break;
      this.start(streak, now);
    }
    // a streak that finds none waiting is dropped
    this.due = Math.min(this.due, 1);
  }

  private between([low, high]: readonly [number, number]): number {
    return low + (high - low) * this.random();
  }

  private start(streak: Streak, now: number) {
    const { span, height, width, length, behind, life, out, tilt } = GLIDER_RIBBONS;
    const front = Vector3.create((this.random() - 0.5) * span, (this.random() - 0.5) * height, this.between(behind));
    const long = this.between(length);
    streak.half = this.between(life) / 2;
    streak.phase = 'growing';
    streak.since = now;
    streak.until = now + streak.half;
    // a turn about the wing's up turns its forward to the side the streak starts on
    const side = front.x < 0 ? -1 : 1;
    streak.turn = Quaternion.fromEulerDegrees((2 * this.random() - 1) * tilt, side * this.between(out), 0);
    // the wing's forward is the avatar's back: the streak grows back from its front end, along its turn
    const middle = Vector3.add(front, Vector3.rotate(Vector3.create(0, 0, long / 2), streak.turn));
    // the Tween places it; until then it keeps the last scale a Tween gave it, or its first, both without width
    VisibilityComponent.getMutable(streak.entity).visible = true;
    const thin = Vector3.create(width, width, 0);
    this.tween(streak, streak.half, { start: front, end: middle }, { start: thin, end: Vector3.create(width, width, long) });
  }

  // Thins the streak out over `seconds` from where its Tween has it at `now`.
  private thin(streak: Streak, now: number, seconds: number) {
    const { position, scale } = this.tweenAt(streak, now);
    streak.phase = 'thinning';
    streak.since = now;
    streak.until = now + seconds;
    const end = Vector3.create(0, 0, scale.z);
    this.tween(streak, seconds, { start: position, end: Vector3.clone(position) }, { start: scale, end });
  }

  private end(streak: Streak) {
    streak.phase = 'waiting';
    VisibilityComponent.getMutable(streak.entity).visible = false;
    Tween.deleteFrom(streak.entity);
  }

  // The streak's position and scale at `now` s by its linear Tween, from its start at `since` to its end at `until`.
  private tweenAt(streak: Streak, now: number): { position: Vector3.MutableVector3; scale: Vector3.MutableVector3 } {
    const mode = Tween.get(streak.entity).mode;
    if (mode?.$case !== 'moveRotateScale') throw new Error('a streak tweens its position and scale');
    const { positionStart, positionEnd, scaleStart, scaleEnd } = mode.moveRotateScale;
    const t = Math.min(Math.max((now - streak.since) / (streak.until - streak.since), 0), 1);
    return { position: Vector3.lerp(positionStart!, positionEnd!, t), scale: Vector3.lerp(scaleStart!, scaleEnd!, t) };
  }

  private tween(
    streak: Streak, seconds: number, position: { start: Vector3; end: Vector3 }, scale: { start: Vector3; end: Vector3 },
  ) {
    Tween.createOrReplace(streak.entity, {
      duration: seconds * 1000,
      easingFunction: EasingFunction.EF_LINEAR,
      mode: Tween.Mode.MoveRotateScale({
        position, scale, rotation: { start: { ...streak.turn }, end: { ...streak.turn } },
      }),
    });
  }
}

// ---------------------------------------------------------------- warm-up

// The first time the engine draws an effect it compiles the effect's shaders and loads its texture; on web that froze
// the page for 0.35 to 0.5 s, once for each effect. The scene draws an unseen copy of each effect from its start, and
// removes the copies WARM_UP_TIME s of the engine's frames after its first tick with the player in the world.
export const WARM_UP_TIME = 3;

// Whether the player is in the world, where the engine draws the scene's particles. The scene ticks from the start,
// but while the realm loads the player is out of the world: the engine emits no particle of a scene the player is not
// in, and plays no animation a scene publishes for the player. Once it plays an animation that a scene, this one or
// another, publishes for the player, it reports that animation's state to the scene.
export function playerInWorld(): boolean {
  return AvatarMovementInfo.getOrNull(engine.PlayerEntity)?.activeAnimationState !== undefined;
}

// Sets an unseen copy of an effect on an entity under the player's.
export type WarmUpCopy = (entity: Entity) => void;

const CLEAR = Color4.create(1, 1, 1, 0);

// An effect's particles, unseen: its shape, space, texture, facing and changes over time, which pick the engine's
// shaders, with transparent particles that it emits all along.
export function unseenParticles(particles: PBParticleSystem): WarmUpCopy {
  return (entity) => ParticleSystem.create(entity, {
    ...particles,
    initialColor: { start: CLEAR, end: CLEAR },
    loop: true,
    rate: 10,
    maxParticles: 4,
    bursts: undefined,
    active: true,
    playbackState: PBParticleSystem_PlaybackState.PS_PLAYING,
  });
}

// m: an unseen ribbon's size, far under a pixel
export const UNSEEN_SIZE = 0.001;
// A ribbon streak, unseen: its box and material, far under a pixel.
export const unseenRibbon: WarmUpCopy = (entity) => {
  Transform.getMutable(entity).scale = Vector3.create(UNSEEN_SIZE, UNSEEN_SIZE, UNSEEN_SIZE);
  MeshRenderer.setBox(entity);
  Material.setBasicMaterial(entity, ribbonMaterial());
};

// The effects: the dust (the footsteps' too) and the ring share their shaders and texture; the wind's streaks have
// their own material.
export const EFFECT_WARM_UPS: WarmUpCopy[] = [unseenParticles(DUST.particles), unseenRibbon];

// The unseen copies, under `parent` (the player's entity, at its feet, in view), from now until WARM_UP_TIME after the
// first tick that `inWorld`.
export function warmUpEffects(parent: Entity, copies: WarmUpCopy[], inWorld: () => boolean = playerInWorld): Entity[] {
  const entities = copies.map((copy) => {
    const entity = engine.addEntity();
    Transform.create(entity, { parent });
    copy(entity);
    return entity;
  });
  let left = WARM_UP_TIME;
  let arrived = false;
  const warmUp = (dt: number) => {
    // the frames before this tick may have been out of the world
    if (!arrived) {
      arrived = inWorld();
      return;
    }
    left -= dt;
    if (left > 0) return;
    for (const entity of entities) engine.removeEntity(entity);
    engine.removeSystem(warmUp);
  };
  engine.addSystem(warmUp);
  return entities;
}

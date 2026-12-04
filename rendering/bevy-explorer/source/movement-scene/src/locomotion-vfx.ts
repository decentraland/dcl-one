// The local player's locomotion effects: dust where a jump leaves the ground and where a fall lands, a ring where an
// air jump starts, dust at the foot of each footstep, and the glider's wind. The scene finds the events in
// its own movement model and draws them with the SDK's ParticleSystem, from a fixed set of emitters that cost nothing
// while they wait.
import {
  AvatarAnchorPointType, AvatarAttach, AvatarMovementInfo, EasingFunction, engine, Entity, Material, MeshRenderer, ParticleSystem,
  PBParticleSystem, PBParticleSystem_BlendMode, PBParticleSystem_PlaybackState, PBParticleSystem_SimulationSpace,
  Transform, Tween, VisibilityComponent,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import type { AnimationTick } from './animation-parameters'
import { LOCOMOTION } from './character-animator'

// m: a landing makes its sound and its dust only when its fall started more than this above it, so a step off a curb
// stays quiet.
export const LANDING_EFFECT_DROP = 0.5
// s: the least time between two jump puffs, and between two landing puffs. The ring has none.
export const DUST_INTERVAL = 0.25
// s: the least time between two footstep puffs, by the gait of the clip that steps. The scene hears a step on the first
// tick after its clip time, and with ticks of 1/30 s that vary by up to 33 ms, a step heard up to 66 ms late and the
// next heard on time come 66 ms closer than their clip times. The jog's steps, at 0.21 and 0.54 s of its 0.667 s clip,
// come 0.33 and 0.337 s apart, and its least time stays under 0.33 s less 66 ms, so it holds back no jog step. The run
// plays the same step times on its 0.533 s clip, so its feet come down 0.21 and 0.323 s apart: its least time holds back
// some of the steps 0.21 s after the last (about 14% of the run's steps on uneven ticks) until the run's footstep times
// are its own.
export const STEP_INTERVAL: Record<string, number> = {
  [LOCOMOTION.walk]: 0.37, [LOCOMOTION.jog]: 0.26, [LOCOMOTION.run]: 0.2,
}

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
  landing: boolean; // the avatar lands from more than LANDING_EFFECT_DROP; the landing sound plays on it too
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
  readonly slots: Slot[];
  // events that found every slot busy
  dropped = 0;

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

  // An armed slot to play a burst at `now`, or undefined (counted in `dropped`) when none is.
  claim(now: number): number | undefined {
    const i = this.slots.findIndex((slot) => slot.state === 'armed');
    if (i < 0) {
      this.dropped += 1;
      return undefined;
    }
    this.slots[i] = { state: 'playing', until: now + this.lifetime, stoppedTicks: 0 };
    return i;
  }
}

export type Emitter = {
  tick(now: number): void;
  burst(now: number): boolean;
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
  readonly pool: BurstPool;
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
// the glider wind's soft dot
const SOFT_DOT = { src: 'assets/textures/dust.png' };
// the dust's and the ring's lump: a solid core half its size and a soft edge, still half opaque across three quarters
// of it (tools/textures.ts)
const LUMP = { src: 'assets/textures/lump.png' };
// white, turning a light blue over the particles' lifetime, and fading out or to half opaque
const FADE_OUT = { start: Color4.White(), end: Color4.create(0.43, 0.83, 1, 0) };
const TO_HALF = { start: Color4.White(), end: Color4.create(0.43, 0.83, 1, 0.5) };

// A puff of dust: two lumps, and three more at even odds each, of 0.16 to 0.34 m, half opaque across 0.12 to 0.26 m.
// A linear colour cannot hold them opaque and then fade, so they fade to half opaque and shrink to a fifth: three
// quarters into their life they are still 0.6 opaque, at 0.4 of their size. They leave at 2 to 3.5 m/s within 20
// degrees of the cone's axis, from a disc of 0.1 m, and live 0.2 s: along UP_AND_BACK they rise 0.3 to 0.55 m and drift
// back at about 1.8 m/s, left where they were thrown.
const DUST_PARTICLES: PBParticleSystem = {
  rate: 0,
  loop: false,
  maxParticles: 5,
  lifetime: 0.2,
  initialSize: { start: 0.16, end: 0.34 },
  sizeOverTime: { start: 1, end: 0.2 },
  initialVelocitySpeed: { start: 2, end: 3.5 },
  colorOverTime: TO_HALF,
  texture: LUMP,
  blendMode: PBParticleSystem_BlendMode.PSB_ALPHA,
  simulationSpace: PBParticleSystem_SimulationSpace.PSS_WORLD,
  shape: { $case: 'cone', cone: { angle: 20, radius: 0.1 } },
  bursts: { values: [{ time: 0, count: 2 }, ...[1, 2, 3].map(() => ({ time: 0, count: 1, probability: 0.5 }))] },
};

// An air jump's ring: 20 lumps of 0.16 m, half opaque across 0.12 m, thrown out at 2.5 m/s from a disc of 0.2 m, the
// outer ones level, living 0.2 s and shrinking as the dust's: the ring is 1.15 m across three quarters into its life,
// while its lumps are still 0.6 opaque, and 1.3 m when they are gone.
const RING_PARTICLES: PBParticleSystem = {
  ...DUST_PARTICLES,
  maxParticles: 20,
  initialSize: { start: 0.16, end: 0.16 },
  initialVelocitySpeed: { start: 2.5, end: 2.5 },
  shape: { $case: 'cone', cone: { angle: 90, radius: 0.2 } },
  bursts: { values: [{ time: 0, count: 20 }] },
};

// A burst holds its slot from its play to the first tick its particles are gone, then STOPPED_TICKS ticks more: its
// lifetime rounded up to whole ticks, plus two ticks.
//
// A jump's and a landing's puff. Jumps come at most once a DUST_INTERVAL, as do landings, so while a puff holds its slot
// less than two intervals (0.5 s) each holds at most two slots: 0.2 s plus two ticks is about 0.27 s at 30 fps, and
// stays under 0.5 s for ticks up to 0.1 s. Longer ticks may drop a puff.
export const DUST: BurstEffect = { particles: DUST_PARTICLES, rotation: UP_AND_BACK, poolSize: 4 };
// Air jumps come at least AIR_JUMP_COOLDOWN (0.32 s) apart, so three slots hold every ring while a ring holds its slot
// less than 0.96 s: 0.2 s plus at most three ticks stays under that for ticks up to 0.25 s, the longest the scene runs.
export const RING: BurstEffect = { particles: RING_PARTICLES, rotation: UP, poolSize: 3 };
// A footstep's puff, the jump's, from two emitters on each foot. Puffs come at least a STEP_INTERVAL apart (0.2 s
// running), and the scene usually picks the feet in turn, but it may pick the same foot on two steps in a row (a sharp
// turn, a stair): two emitters on each foot hold every puff while a puff holds its slot less than two STEP_INTERVALs
// (0.4 s), for ticks up to 1/15 s. A puff that finds both of its foot's emitters busy is dropped.
export const FOOT_DUST: BurstEffect = { ...DUST, poolSize: 2 };
// m: a footstep's puff starts at most this far below the foot's bone, at the sole: on the ground under a planted foot.
export const ANKLE_HEIGHT = 0.1;

// The footstep dust: emitters on each foot, under an entity the engine attaches to the foot's bone. A step puffs at the
// foot further forward along the avatar's facing, the one that comes down: the step's event, the clip time its sound
// plays at, does not name its foot, and at a heel strike the foot behind, on its toes, has the lower ankle. The engine
// writes each attached entity's pose back from the player's last frame: its position from the player's, not turned
// into the player's facing, and its rotation from the player's. An emitter on a bone moves and turns with it, so each
// burst sets its emitter down to the sole and turns it from the foot's rotation to UP_AND_BACK from the player's.
export class FootDust implements Emitter {
  // the attached entities, left and right
  readonly feet: Entity[] = [];
  readonly emitters = [new BurstEmitters(FOOT_DUST), new BurstEmitters(FOOT_DUST)];

  init() {
    [AvatarAnchorPointType.AAPT_LEFT_FOOT, AvatarAnchorPointType.AAPT_RIGHT_FOOT].forEach((anchorPointId, i) => {
      const foot = engine.addEntity();
      AvatarAttach.create(foot, { anchorPointId });
      this.feet.push(foot);
      this.emitters[i].init(foot);
    });
  }

  tick(now: number) {
    for (const emitter of this.emitters) emitter.tick(now);
  }

  burst(now: number): boolean {
    const [left, right] = this.feet.map((foot) => Transform.getOrNull(foot));
    const facing = Vector3.rotate(Vector3.Forward(), Transform.getOrNull(engine.PlayerEntity)?.rotation ?? Quaternion.Identity());
    const ahead = (pose: Place | null) => (pose === null ? -Infinity : Vector3.dot(pose.position, facing));
    // the left foot until the engine has written a pose back
    const i = ahead(right) > ahead(left) ? 1 : 0;
    const pose = i === 1 ? right : left;
    return this.emitters[i].burst(now, pose ? underFoot(pose) : undefined);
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

// The animation the scene publishes on a tick, before the jump and landing sounds join it: a walk, jog or run clip that
// plays a sound on the tick plays its footstep.
export type PublishedAnimation = { src: string; sounds?: string[] };

// The glide on a tick: whether the avatar glides, and its speed across the ground in m/s.
export type Glide = { gliding: boolean; horizontalSpeed: number };

export class LocomotionVfx {
  private lastJumpDust = -Infinity;
  private lastLandingDust = -Infinity;
  private lastStepDust = -Infinity;

  constructor(
    private readonly dust: Emitter, private readonly ring: Emitter, private readonly feet: Emitter,
    private readonly wind: Wind,
  ) {}

  // A tick at `now` s: its events, the animation it publishes and the glide.
  update(now: number, events: MovementEvents, animation: PublishedAnimation, glide: Glide) {
    this.dust.tick(now);
    this.ring.tick(now);
    this.feet.tick(now);
    this.wind.update(now, glide.gliding, glide.horizontalSpeed);
    const stepInterval = (animation.sounds?.length ?? 0) > 0 ? STEP_INTERVAL[animation.src] : undefined;
    if (stepInterval !== undefined && now - this.lastStepDust >= stepInterval && this.feet.burst(now)) {
      this.lastStepDust = now;
    }
    if (events.jump && now - this.lastJumpDust >= DUST_INTERVAL && this.dust.burst(now)) {
      this.lastJumpDust = now;
    }
    if (events.landing && now - this.lastLandingDust >= DUST_INTERVAL && this.dust.burst(now)) {
      this.lastLandingDust = now;
    }
    if (events.airJump) this.ring.burst(now);
  }
}

// ---------------------------------------------------------------- glider wind

// m/s: the glider throws wind while it glides faster than this across the ground.
export const GLIDER_WIND_SPEED = 1;
// m: the wind emitter's height above the feet, below the glider's wing (GLIDER_RIBBONS.wing).
export const GLIDER_WIND_HEIGHT = 2;

// Points of 0.05 to 0.09 m thrown back at 5 m/s, 10 a second, from a line 3.5 m long across the avatar, living 1.2 s
// and fading from half opaque. They move with the avatar (local space): while it glides at about 5 m/s they hang
// nearly still in the air behind it.
export const GLIDER_WIND: PBParticleSystem = {
  rate: 10,
  loop: true,
  maxParticles: 16,
  lifetime: 1.2,
  initialSize: { start: 0.05, end: 0.09 },
  initialVelocitySpeed: { start: 5, end: 5 },
  colorOverTime: { start: Color4.create(1, 1, 1, 0.53), end: Color4.create(1, 1, 1, 0) },
  texture: SOFT_DOT,
  blendMode: PBParticleSystem_BlendMode.PSB_ALPHA,
  simulationSpace: PBParticleSystem_SimulationSpace.PSS_LOCAL,
  // a box throws along the emitter's forward
  shape: { $case: 'box', box: { size: { x: 3.5, y: 0.05, z: 0.05 } } },
};
// The emitter faces back: it throws the wind behind the glider.
const BACK = Quaternion.fromEulerDegrees(0, 180, 0);

// The glider's wind: one looping emitter 2 m above the feet, on an entity the engine attaches to the avatar's position, so it
// follows the avatar. It emits while the avatar glides faster than GLIDER_WIND_SPEED across the
// ground. Once it stops emitting, it stops playing when its last particles are gone: a playing emitter costs the engine
// a simulation step every frame, even with no particles.
export class GliderWind implements Wind {
  emitter: Entity | undefined;
  // s: when the last particles are gone, while the emitter plays without emitting
  private fadedAt: number | undefined = undefined;

  init() {
    const avatar = engine.addEntity();
    AvatarAttach.create(avatar, { anchorPointId: AvatarAnchorPointType.AAPT_POSITION });
    this.emitter = engine.addEntity();
    Transform.create(this.emitter, { parent: avatar, position: { x: 0, y: GLIDER_WIND_HEIGHT, z: 0 }, rotation: BACK });
    ParticleSystem.create(this.emitter, { ...GLIDER_WIND, active: false, playbackState: PBParticleSystem_PlaybackState.PS_STOPPED });
  }

  // A tick at `now` s: whether the avatar glides, and its speed across the ground in m/s.
  update(now: number, gliding: boolean, horizontalSpeed: number) {
    if (this.emitter === undefined) return;
    const blowing = gliding && horizontalSpeed > GLIDER_WIND_SPEED;
    const particles = ParticleSystem.get(this.emitter);
    const playing = particles.playbackState !== PBParticleSystem_PlaybackState.PS_STOPPED;
    if (blowing) {
      if (!playing || particles.active !== true) {
        const mutable = ParticleSystem.getMutable(this.emitter);
        mutable.active = true;
        mutable.playbackState = PBParticleSystem_PlaybackState.PS_PLAYING;
      }
    } else if (playing) {
      if (particles.active === true) {
        ParticleSystem.getMutable(this.emitter).active = false;
        this.fadedAt = now + (GLIDER_WIND.lifetime ?? 0);
      } else if (this.fadedAt !== undefined && now >= this.fadedAt) {
        ParticleSystem.getMutable(this.emitter).playbackState = PBParticleSystem_PlaybackState.PS_STOPPED;
        this.fadedAt = undefined;
      }
    }
  }
}

// ---------------------------------------------------------------- alternatives on trial

// The air jump's ring as a texture, the alternative to the points: one particle that lies flat (across the cone's
// axis, turned up), ring.png, whose ring sits at RING_TEXTURE_PEAK of the quad's half-size. It grows from 0.36 to 1.2 m
// across in 0.18 s and fades out over its 0.2 s.
export const RING_TEXTURE_PEAK = 0.9;
export const RING_TEXTURE: BurstEffect = {
  particles: {
    ...RING_PARTICLES,
    maxParticles: 1,
    initialSize: { start: 0.4, end: 0.4 },
    sizeOverTime: { start: 1, end: 3.6 },
    initialVelocitySpeed: { start: 0, end: 0 },
    colorOverTime: FADE_OUT,
    texture: { src: 'assets/textures/ring.png' },
    billboard: false,
    shape: { $case: 'point', point: {} },
    bursts: { values: [{ time: 0, count: 1 }] },
  },
  rotation: UP,
  poolSize: RING.poolSize,
};

// The glider's wind as ribbons, the alternative to the points: thin streaks, three a second while the avatar glides
// faster than GLIDER_WIND_SPEED across the ground, three or four at once. Each starts 0.5 to 1 m behind a line 2 m across
// the avatar at the glider's wing, 2.6 m above its feet, within 0.2 m of that height, grows back to 3 to 5 m over half
// its life and thins out over the rest, and lives 1.2 to 1.6 s. It moves with the avatar.
export const GLIDER_RIBBONS = {
  rate: 3,
  // m: the wing's height above the feet in the glide clips
  wing: 2.6,
  span: 2,
  height: 0.2,
  // m: two pixels or more at the default camera's 4.6 m
  width: 0.045,
  length: [3, 5],
  behind: [0.5, 1],
  life: [1.2, 1.6],
  // the most streaks at once: three a second, living up to 1.6 s
  count: 5,
} as const;
// An alpha texture, which the engine loads as sRGB and reads by its linear colour's length: 0 at a streak's ends and
// edges, 0.5 in its middle (tools/textures.ts draws it).
const RIBBON_ALPHA = 'assets/textures/ribbon.png';
const ribbonMaterial = () => ({ diffuseColor: Color4.White(), alphaTexture: Material.Texture.Common({ src: RIBBON_ALPHA }) });

type Streak = { entity: Entity; phase: 'waiting' | 'growing' | 'thinning'; until: number; half: number };

// A streak is a box on an entity under the wing, with an unlit material and the alpha texture; a waiting streak is
// hidden and has no Tween, so it costs the engine nothing. The engine grows and thins it with a Tween, and writes its
// Transform and the Tween's state back to the scene every frame while it tweens; the scene writes only when a streak
// starts (its Tween and visibility), turns to thinning and ends.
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
      this.streaks.push({ entity, phase: 'waiting', until: 0, half: 0 });
    }
  }

  update(now: number, gliding: boolean, horizontalSpeed: number) {
    if (this.wing === undefined) return;
    for (const streak of this.streaks) {
      if (streak.phase === 'growing' && now >= streak.until) this.thin(streak, now);
      else if (streak.phase === 'thinning' && now >= streak.until) this.end(streak);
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
    const { span, height, width, length, behind, life } = GLIDER_RIBBONS;
    const front = Vector3.create((this.random() - 0.5) * span, (this.random() - 0.5) * height, this.between(behind));
    const long = this.between(length);
    streak.half = this.between(life) / 2;
    streak.phase = 'growing';
    streak.until = now + streak.half;
    // the wing's forward is the avatar's back: the streak grows back from its front end
    const middle = Vector3.add(front, Vector3.create(0, 0, long / 2));
    // the Tween places it; until then it keeps the last scale a Tween gave it, or its first, both without width
    VisibilityComponent.getMutable(streak.entity).visible = true;
    const thin = Vector3.create(width, width, 0);
    this.tween(streak, { start: front, end: middle }, { start: thin, end: Vector3.create(width, width, long) });
  }

  private thin(streak: Streak, now: number) {
    const { position, scale } = this.tweenEnd(streak);
    streak.phase = 'thinning';
    streak.until = now + streak.half;
    const middle = Vector3.clone(position);
    this.tween(streak, { start: middle, end: middle }, { start: Vector3.clone(scale), end: Vector3.create(0, 0, scale.z) });
  }

  private end(streak: Streak) {
    streak.phase = 'waiting';
    VisibilityComponent.getMutable(streak.entity).visible = false;
    Tween.deleteFrom(streak.entity);
  }

  private tweenEnd(streak: Streak): { position: Vector3.ReadonlyVector3; scale: Vector3.ReadonlyVector3 } {
    const mode = Tween.get(streak.entity).mode;
    if (mode?.$case !== 'moveRotateScale') throw new Error('a streak tweens its position and scale');
    return { position: mode.moveRotateScale.positionEnd!, scale: mode.moveRotateScale.scaleEnd! };
  }

  private tween(
    streak: Streak, position: { start: Vector3; end: Vector3 }, scale: { start: Vector3; end: Vector3 },
  ) {
    Tween.createOrReplace(streak.entity, {
      duration: streak.half * 1000,
      easingFunction: EasingFunction.EF_LINEAR,
      mode: Tween.Mode.MoveRotateScale({
        position, scale, rotation: { start: Quaternion.Identity(), end: Quaternion.Identity() },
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

// The ribbons' warm-up copy, on trial with them: it goes with the ribbons, or joins EFFECT_WARM_UPS. // vfx-ab
// m: an unseen ribbon's size, far under a pixel // vfx-ab
export const UNSEEN_SIZE = 0.001; // vfx-ab
// A ribbon streak, unseen: its box and material, far under a pixel. // vfx-ab
export const unseenRibbon: WarmUpCopy = (entity) => { // vfx-ab
  Transform.getMutable(entity).scale = Vector3.create(UNSEEN_SIZE, UNSEEN_SIZE, UNSEEN_SIZE); // vfx-ab
  MeshRenderer.setBox(entity); // vfx-ab
  Material.setBasicMaterial(entity, ribbonMaterial()); // vfx-ab
}; // vfx-ab

// The effects in use: the dust (the footsteps' too) and the ring share their shaders and texture; the wind has its own.
export const EFFECT_WARM_UPS: WarmUpCopy[] = [unseenParticles(DUST.particles), unseenParticles(GLIDER_WIND)];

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

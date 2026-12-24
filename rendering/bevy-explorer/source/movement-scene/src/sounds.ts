// The avatar's movement sounds, the slide's and the glider's opening and closing included: the clips index.ts lists in
// MovementAnimation.sounds on the tick each plays. The engine plays each listed clip once on the avatar's audio bus; the
// field lasts one frame, so a clip is listed only on the tick its event happens.
import { Gait, LocomotionClip, PlayedClip } from './animation-parameters';
import { Pose } from './animator';
import { GLIDER_CLOSE_SOUND_CLIPS, LOCOMOTION, SLIDE } from './character-animator';
import { GlideProp } from './glide-prop';

const SOUNDS = 'assets/sounds/avatar/';
const pool = (name: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${SOUNDS}avatar_footstep_${name}${String(i + 1).padStart(2, '0')}.wav`);
export const JUMP_SOUNDS = pool('jump', 3);
export const LAND_SOUNDS = pool('land', 2);
export const AIR_JUMP_SOUND = `${SOUNDS}avatar_double_jump.mp3`;
export const SLIDE_SOUNDS = pool('slide', 3);
// the glider's sounds, its loops (glider-sound.ts) included
export const GLIDER_SOUNDS = 'assets/sounds/glider/';
export const GLIDER_OPEN_SOUND = `${GLIDER_SOUNDS}Glider_Open.mp3`;
export const GLIDER_CLOSE_SOUND = `${GLIDER_SOUNDS}Glider_Close.mp3`;

// The times (s into each locomotion clip, 60 fps) at which a foot lands: the right foot, then the left. Each lies inside
// its clip, so a looping clip steps evenly. The footstep dust starts at the reach each clip has on its marks
// (LANDING_REACH, locomotion-vfx.ts), so a change of a mark or of its clip measures that again, and the swings its test
// lists.
const frames = (n: number) => n / 60;
export const STEP_MARKS: Record<string, number[]> = {
  [LOCOMOTION.walk]: [frames(1), frames(31)],
  [LOCOMOTION.jog]: [frames(3), frames(23)],
  [LOCOMOTION.run]: [frames(1), frames(17)],
};
export type Foot = 'right' | 'left';
// the foot that lands on each mark, in their order
export const MARK_FEET: Foot[] = ['right', 'left'];
// The times (s into the Slide clip, 60 fps) at which the slide scrapes: four to its 40 frames.
export const SLIDE_MARKS = [frames(0), frames(10), frames(20), frames(30)];

// The step sounds of the gait the keys ask for, or the gait a move the engine makes plays, whichever clip the movement
// blend plays, and the least time (s) between two of its steps: a clip a scene speeds up, or a switch of clip on the way
// to the gait, steps no faster. Standing keys take the walk's: the blend eases down through the walk.
type Steps = { sounds: string[]; interval: number };
const WALK_STEPS: Steps = { sounds: pool('walk', 8), interval: 0.37 };
export const STEPS: Record<Gait, Steps> = {
  idle: WALK_STEPS,
  walk: WALK_STEPS,
  jog: { sounds: pool('light', 4), interval: 0.31 },
  run: { sounds: pool('run', 8), interval: 0.25 },
};
// Every clip the sounds play, each once: the scene preloads them (index.ts).
export const SOUND_FILES: string[] = [
  ...new Set([
    ...Object.values(STEPS).flatMap((steps) => steps.sounds),
    ...JUMP_SOUNDS,
    ...LAND_SOUNDS,
    AIR_JUMP_SOUND,
    ...SLIDE_SOUNDS,
    GLIDER_OPEN_SOUND,
    GLIDER_CLOSE_SOUND,
  ]),
];
// A step sounds only above this movement blend: a creep plays the walk without its steps.
const STEP_MOVE_BLEND = 0.1;

// A landing from a drop of at least this height (m) sounds, so stepping off a small curb stays silent.
const LAND_DROP = 0.5;

// One tick of the scene as its sounds read it.
export type SoundTick = {
  // s, the scene's clock: the engine's previousStepTime summed over the ticks, each up to MAX_TICK_TIME. It stands a
  // frame ahead of the `played` report this tick reads: the last previousStepTime covers the engine's frame before this
  // tick, while the report gives the playback from before that frame.
  time: number;
  pose: Pose; // the base layer's pose of this tick
  locomotion: LocomotionClip; // the clip the Movement state plays on this tick
  fall: LocomotionClip | undefined; // the clip a fall state plays on this tick, its loop or the slide; else undefined
  start: number | undefined; // s, the playback time this tick publishes for its clip, when it starts the clip part way
  played: PlayedClip | undefined; // the engine's last report of the clip it plays
  gait: Gait; // the gait the animation plays: the keys', or that of a move the engine makes (AnimationTick.gait)
  moveBlend: number; // the movement blend of this tick
  // not IsGrounded: a jump rises, or the avatar is off the ground other than stuck on a steep face
  jumpingOrFalling: boolean;
  newJump: boolean; // a jump launched on this tick
  height: number; // m, the player's
  glideProp: GlideProp; // the glider's state after this tick
};

// A step heard on a tick: the clip that stepped and the foot that landed.
export type Footstep = { src: string; foot: Foot };

export class AvatarSounds {
  // The step this tick's update heard, the moment its sound plays, or undefined: the footstep dust plays on it.
  heardStep: Footstep | undefined = undefined;
  // Whether this tick's update heard a ground jump, an air jump and a landing, as their sounds play: their dust and the
  // air jump's ring play on them.
  heardJump = false;
  heardAirJump = false;
  heardLanding = false;
  // the marks of the playing clip, heard once the engine reports the clip past them
  private readonly clip = new ClipTracker();
  // s, the scene's clock: the time the foot of the last step heard landed.
  private lastStepTime = -Infinity;
  get stepTime(): number {
    return this.lastStepTime;
  }
  // The highest point since the avatar left the ground, for the landing's drop.
  private topHeight = -Infinity;
  private wasJumpingOrFalling = false;
  // The glider's state last tick, and whether this opening's closing sound has played: before the first opening there
  // is nothing to close.
  private glideProp = GlideProp.CLOSED;
  private gliderClosed = true;

  constructor(private readonly random: () => number = () => Math.random()) {}

  // The clips to play on this tick.
  update(t: SoundTick): string[] {
    this.heardStep = undefined;
    if (t.jumpingOrFalling) this.topHeight = Math.max(this.topHeight, t.height);
    const landed = this.wasJumpingOrFalling && !t.jumpingOrFalling;
    this.wasJumpingOrFalling = t.jumpingOrFalling;
    const drop = this.topHeight - t.height;
    if (landed) this.topHeight = -Infinity;

    // a tick that hears several marks sounds the latest
    const crossed = this.clip.crossed(t).pop();
    // An air jump sounds as it starts the Double Jump state, on its press; its launch, still in that state, is silent.
    const airJump = t.pose.state === 'Double Jump';
    this.heardJump = t.newJump && !airJump;
    this.heardAirJump = airJump && t.pose.entered;
    this.heardLanding = landed && drop > LAND_DROP;
    return [
      ...(crossed !== undefined ? this.mark(t, crossed) : []),
      ...(this.heardJump ? [this.pick(JUMP_SOUNDS)] : []),
      ...(this.heardAirJump ? [AIR_JUMP_SOUND] : []),
      ...(this.heardLanding ? [this.pick(LAND_SOUNDS)] : []),
      ...this.glider(t),
    ];
  }

  // The glider's sounds: one as it starts opening and one as it starts closing, once per opening. The closing sound
  // plays with the first of a clip of GLIDER_CLOSE_SOUND_CLIPS starting and the glider's state starting to close: a
  // landing starts its clip a tick before the state closes, and the hard landing's clip, with no glider in it, sounds a
  // glider that was still opening before its state starts to close.
  private glider(t: SoundTick): string[] {
    const sounds: string[] = [];
    if (t.glideProp === GlideProp.OPENING && this.glideProp !== GlideProp.OPENING) {
      sounds.push(GLIDER_OPEN_SOUND);
      this.gliderClosed = false;
    }
    const closeClipStarts = t.pose.entered && t.pose.clip !== undefined && GLIDER_CLOSE_SOUND_CLIPS.has(t.pose.clip);
    if (!this.gliderClosed && (closeClipStarts || (t.glideProp === GlideProp.CLOSING && this.glideProp !== GlideProp.CLOSING))) {
      sounds.push(GLIDER_CLOSE_SOUND);
      this.gliderClosed = true;
    }
    this.glideProp = t.glideProp;
    return sounds;
  }

  // The sound of the mark the played clip crossed since the last tick. The slide's scrapes: no least interval holds them
  // back, and the clip plays off the ground, so neither do the steps' rules. A step's names the foot that landed, at the
  // time it landed: a tick hears its step up to a tick late, so the interval between two steps counts from their marks,
  // not from the ticks that hear them.
  private mark(t: SoundTick, crossed: CrossedMark): string[] {
    if (crossed.src === SLIDE) return [this.pick(SLIDE_SOUNDS)];
    return this.step(t, markTime(t, crossed), MARK_FEET[crossed.mark]);
  }

  // The step of the `foot` that landed at `time`, when the step rule (stepAllowed) lets it sound.
  private step(t: SoundTick, time: number, foot: Foot): string[] {
    if (!stepAllowed(t, time, this.lastStepTime)) return [];
    this.lastStepTime = time;
    this.heardStep = { src: t.locomotion.src, foot };
    return [this.pick(STEPS[t.gait].sounds)];
  }

  private pick(sounds: string[]): string {
    return sounds[Math.floor(this.random() * sounds.length)];
  }
}

// The step rule, which the footstep dust (locomotion-vfx.ts) shares: a foot that lands at `time` on a tick steps on
// the ground, above the least movement blend and no sooner than the gait's interval after the last step, at
// `lastStepTime`.
export function stepAllowed(t: SoundTick, time: number, lastStepTime: number): boolean {
  return !(t.jumpingOrFalling || t.moveBlend <= STEP_MOVE_BLEND || time - lastStepTime < STEPS[t.gait].interval);
}

// A mark a clip crossed: the clip, the mark's index in the clip's marks, and the playback time (s) since it, negative
// for a mark the clip has yet to reach, which a lead takes.
export type CrossedMark = { src: string; mark: number; since: number };

// The time a tick's crossed mark falls at, on the tick's clock.
export function markTime(t: SoundTick, { since }: CrossedMark): number {
  const speed = t.played?.speed ?? 0;
  return speed > 0 ? t.time - since / speed : t.time;
}

// s: the longest frame a lead counts on
export const LEAD_FRAME = 0.1;
// s: how far short of a clip's end a report of its full length stands: it has not looped, so it has yet to reach the next
// loop's first mark, which may lie on frame 0
const CLIP_END = 1e-6;

// The marks of the clip that plays, each once: a gait clip's, on which its feet land, and the slide's. The one tracker of
// a clip's run, for the sounds and for the footstep dust (locomotion-vfx.ts), which takes the marks `lead` frames
// sooner: those the clip reaches by then at the pace it played since the last report. The frames to come count as long
// as the last one, up to LEAD_FRAME: a longer one is a hitch or a frame rate too low to lead by, and a lead it stretched
// would take a mark long before the clip reaches it.
export class ClipTracker {
  // the clip whose run is tracked, s into it at the last report, and how far past that its marks are taken
  private src: string | undefined = undefined;
  private last = 0;
  private taken = 0;

  constructor(private readonly lead = 0) {}

  // The marks a tick takes, in the clip's order. A clip that starts part way, at the `start` the tick publishes, counts
  // its marks from there; one published with no start, from its first frame. A tick that restarts the clip while it plays
  // counts from its start too: the tick reads the report of the old run's last frame, whose crossed marks still count,
  // with no lead over the restart, and the next report is of the restart. A pose with neither step marks nor the slide's
  // (idle, a jump, a fall loop) ends the run: a return to the clip counts from its start again.
  crossed(t: SoundTick): CrossedMark[] {
    const clip = markedClip(t);
    const tracked = clip !== undefined && this.src === clip.src;
    this.src = clip?.src;
    if (!tracked) this.taken = 0;
    if (clip === undefined) return [];
    const { start, played } = t;
    if (played === undefined || played.src !== clip.src || start !== undefined) {
      const crossed = tracked && played?.src === clip.src ? this.walk(clip, played, 0) : [];
      // A tick publishes `start` only as it takes up its clip, so the ticks after it keep that start until the engine
      // reports the clip, rather than count from 0. When the engine reports another clip or none for some ticks while the
      // clip stays published (an emote, a gap in the reports), the time kept may be stale: once the reports resume, at
      // most one mark is lost, or one is dated from the wrong mark through the loop wrap's guess.
      if (start !== undefined || !tracked) this.last = start ?? 0;
      this.taken = 0;
      return crossed;
    }
    if (!tracked) this.last = played.playbackTime;
    return this.walk(clip, played, this.lead);
  }

  // The marks from where the last tick took them to where the clip stands in the report `played`, and `lead` frames on.
  // A playback time that goes back is a loop when it goes back by more than half the clip, and otherwise backward play,
  // which crosses nothing, so a scrubbing clip can't fire a storm of marks.
  private walk({ src, marks }: MarkedClip, { playbackTime, duration, speed }: PlayedClip, lead: number): CrossedMark[] {
    const { last, taken } = this;
    const cur = duration > 0 ? Math.min(playbackTime, duration - CLIP_END) : playbackTime;
    const wrapped = cur < last && last - cur > duration / 2;
    const end = wrapped ? cur + duration : cur;
    this.last = cur;
    if (end <= last) {
      if (end < last) this.taken = 0;
      return [];
    }
    const ahead = lead * Math.min(end - last, LEAD_FRAME * Math.max(speed, 0));
    const from = last + taken;
    const to = end + ahead;
    // a slower pace may reach less far than the last tick took the marks, and they stay taken that far
    this.taken = Math.max(ahead, from - end);
    const crossed: CrossedMark[] = [];
    const pass = (offset: number) => marks.forEach((m, mark) => {
      const at = offset + m;
      if (at > from && at <= to) crossed.push({ src, mark, since: end - at });
    });
    // a clip of no length crosses each mark once
    if (!(duration > 0)) pass(0);
    else for (let loop = Math.floor(from / duration); loop * duration <= to; loop++) pass(loop * duration);
    return crossed;
  }
}

// The clip a tick plays that has marks: a gait clip or the slide.
type MarkedClip = { src: string; marks: number[] };
function markedClip(t: SoundTick): MarkedClip | undefined {
  if (t.pose.scene === 'fall') return t.fall?.src === SLIDE ? { src: SLIDE, marks: SLIDE_MARKS } : undefined;
  const { src } = t.locomotion;
  return t.pose.scene === 'locomotion' && STEP_MARKS[src] !== undefined ? { src, marks: STEP_MARKS[src] } : undefined;
}

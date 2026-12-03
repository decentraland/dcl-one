// The avatar's movement sounds: the clips index.ts lists in MovementAnimation.sounds on the tick each plays. The engine
// plays each listed clip once on the avatar's audio bus; the field lasts one frame, so a clip is listed only on the tick
// its event happens. Timings and pools mirror the native built-ins in `crates/collectibles/src/emotes.rs`, so this
// scene-driven path behaves as the velocity-based fallback does.
import { Gait, LocomotionClip, PlayedClip } from './animation-parameters';
import { Pose } from './animator';
import { LOCOMOTION } from './character-animator';

const SOUNDS = 'assets/sounds/avatar/';
const pool = (name: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${SOUNDS}avatar_footstep_${name}${String(i + 1).padStart(2, '0')}.wav`);
export const WALK_STEP_SOUNDS = pool('walk', 8);
export const RUN_STEP_SOUNDS = pool('run', 8);
export const JUMP_SOUNDS = pool('jump', 3);
export const LAND_SOUNDS = pool('land', 2);

// Clip-relative playback times (s) at which the walk and run loops put a foot down. Native config: walk (0.41, 0.91),
// run (0.21, 0.54).
const WALK_STEP_TIMES = [0.41, 0.91];
const RUN_STEP_TIMES = [0.21, 0.54];
export const FOOTSTEPS: Record<string, [number[], string[]]> = {
  [LOCOMOTION.walk]: [WALK_STEP_TIMES, WALK_STEP_SOUNDS],
  [LOCOMOTION.jog]: [RUN_STEP_TIMES, RUN_STEP_SOUNDS],
  [LOCOMOTION.run]: [RUN_STEP_TIMES, RUN_STEP_SOUNDS],
};

// A landing from a drop of at least this height (m) sounds, so stepping off a small curb stays silent.
const LAND_DROP = 0.5;

// One tick of the scene as its sounds read it.
export type SoundTick = {
  time: number; // s, the scene's clock at the end of the tick
  pose: Pose; // the base layer's pose of this tick
  locomotion: LocomotionClip; // the clip the Movement state plays on this tick
  played: PlayedClip | undefined; // the engine's last report of the clip it plays
  gait: Gait; // the gait the keys ask for
  moveBlend: number; // the movement blend of this tick
  jumpingOrFalling: boolean; // a jump rises or the avatar is off the ground
  newJump: boolean; // a jump launched on this tick
  height: number; // m, the player's
};

export class AvatarSounds {
  // The playback time of the clip last tracked for footsteps, keyed by its src so a switch of clip resets it.
  private trackedSrc: string | undefined = undefined;
  private trackedTime = 0;
  // The highest point since the avatar left the ground, for the landing's drop.
  private topHeight = -Infinity;
  private wasJumpingOrFalling = false;

  constructor(private readonly random: () => number = () => Math.random()) {}

  // The clips to play on this tick.
  update(t: SoundTick): string[] {
    if (t.jumpingOrFalling) this.topHeight = Math.max(this.topHeight, t.height);
    const landed = this.wasJumpingOrFalling && !t.jumpingOrFalling;
    this.wasJumpingOrFalling = t.jumpingOrFalling;
    const drop = this.topHeight - t.height;
    if (landed) this.topHeight = -Infinity;

    const steps = t.pose.scene === 'locomotion' ? FOOTSTEPS[t.locomotion.src] : undefined;
    return [
      ...(steps !== undefined ? this.footsteps(t.locomotion.src, steps[0], steps[1], t.played, t.locomotion.playbackTime) : []),
      ...(t.newJump ? [this.pick(JUMP_SOUNDS)] : []),
      ...(landed && drop > LAND_DROP ? [this.pick(LAND_SOUNDS)] : []),
    ];
  }

  // A footstep when the played clip crossed one of its marks since the last tick. A clip that starts part way, at
  // `start` s, counts its steps from there.
  private footsteps(src: string, marks: number[], sounds: string[], played: PlayedClip | undefined, start = 0): string[] {
    if (played === undefined || played.src !== src) {
      this.trackedSrc = src;
      this.trackedTime = start;
      return [];
    }
    const cur = played.playbackTime;
    const prev = this.trackedSrc === src ? this.trackedTime : cur;
    this.trackedSrc = src;
    this.trackedTime = cur;
    return markCrossed(prev, cur, played.duration, marks) ? [this.pick(sounds)] : [];
  }

  private pick(sounds: string[]): string {
    return sounds[Math.floor(this.random() * sounds.length)];
  }
}

// Whether the clip's playback time crossed any of the marks (s) while playing forward from `prev` to `cur`. Backward
// motion (a playback time that goes back without a loop) is ignored so a scrubbing clip can't fire a storm of sounds. A
// genuine loop wrap is told from backward play by its apparent reverse jump spanning more than half the clip.
export function markCrossed(prev: number, cur: number, duration: number, marks: number[]): boolean {
  if (cur === prev) return false;
  const isLoopWrap = cur < prev && duration > 0 && prev - cur > duration * 0.5;
  if (cur < prev && !isLoopWrap) return false;
  for (const t of marks) {
    if (isLoopWrap) {
      if (t > prev || t <= cur) return true;
    } else if (t > prev && t <= cur) {
      return true;
    }
  }
  return false;
}

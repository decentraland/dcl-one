// The glider's sound: a one-shot as the glider starts opening and another as it starts closing, and two loops, idle
// and moving, that play from the opening until the glider has closed. While it glides, the loops fade in and the
// moving loop takes over from the idle one as the glide speeds up.
// No ECS writes here: the scene (index.ts) publishes the one-shots with the avatar's animation and creates the loops'
// sources (gliderLoopSources).
import { Entity, PBAudioSource } from '@dcl/sdk/ecs'
import { Pose } from './animator'
import { GLIDER_CLOSE_CLIPS } from './character-animator'
import { GlideProp } from './glide-prop'

export const GLIDER_SOUNDS = {
  open: 'assets/sounds/glider/Glider_Open.mp3',
  close: 'assets/sounds/glider/Glider_Close.mp3',
  idle: 'assets/sounds/glider/Gliding_Idle.mp3',
  moving: 'assets/sounds/glider/Gliding_Forward.mp3',
};

// m/s of the larger horizontal axis at which the moving loop is at full volume and the idle loop silent
const GLIDER_FULL_SPEED = 6;
// s for the engine level (0 idle, 1 full speed) to move all the way
const GLIDER_LEVEL_TIME = 1;
// s for the loops to fade all the way in once the glider glides, or out once it stops gliding
const GLIDER_FADE_TIME = 0.25;

// m above the player's origin, at its feet, at which the loops play: around the glider over the avatar's head
const GLIDER_LOOP_HEIGHT = 2;

export type GliderLoop = { playing: boolean; volume: number };
export type GliderLoopSource = { audioSource: PBAudioSource; transform: { parent: Entity; position: { x: number; y: number; z: number } } };

// The idle and moving loops' sources, stopped and silent: positional, on an entity the engine keeps on `player` around
// the glider, so they fade with distance and pan with the camera as the one-shots at the avatar do.
export function gliderLoopSources(player: Entity): GliderLoopSource[] {
  return [GLIDER_SOUNDS.idle, GLIDER_SOUNDS.moving].map((audioClipUrl) => ({
    audioSource: { audioClipUrl, loop: true, playing: false, volume: 0, global: false },
    transform: { parent: player, position: { x: 0, y: GLIDER_LOOP_HEIGHT, z: 0 } },
  }));
}
export type GliderSoundFrame = { oneShots: string[]; idle: GliderLoop; moving: GliderLoop };

// Whether the base layer's pose of this tick starts a clip with the glider closing.
export function gliderCloseClipStarts(pose: Pose): boolean {
  return pose.entered && pose.clip !== undefined && GLIDER_CLOSE_CLIPS.has(pose.clip);
}

function moveTowards(value: number, target: number, maxDelta: number): number {
  return Math.abs(target - value) <= maxDelta ? target : value + Math.sign(target - value) * maxDelta;
}

export class GliderSound {
  private prop = GlideProp.CLOSED;
  // engine level, eased toward the glide speed over full speed
  private level = 0;
  // the loops' fade, eased toward 1 while gliding and 0 otherwise
  private fade = 0;
  // whether this opening's closing sound has played
  private closed = false;

  // One tick: the glider's state after it, the horizontal velocity (m/s), the time it covers (s) and whether a clip with
  // the glider closing starts on it (gliderCloseClipStarts). The closing sound plays once per opening, with the first of
  // that clip and the glider's state starting to close: a landing starts its clip a tick before the state closes. The
  // level and the fade change only while the glider is out, so the next opening starts from where the last close left
  // them.
  update(prop: GlideProp, vx: number, vz: number, dt: number, closeClipStarts = false): GliderSoundFrame {
    const oneShots: string[] = [];
    if (prop === GlideProp.OPENING && this.prop !== GlideProp.OPENING) {
      oneShots.push(GLIDER_SOUNDS.open);
      this.closed = false;
    }
    if (!this.closed && (closeClipStarts || (prop === GlideProp.CLOSING && this.prop !== GlideProp.CLOSING))) {
      oneShots.push(GLIDER_SOUNDS.close);
      this.closed = true;
    }
    this.prop = prop;

    const out = prop !== GlideProp.CLOSED;
    if (out) {
      const gliding = prop === GlideProp.GLIDING;
      const target = gliding ? Math.min(Math.max(Math.abs(vx), Math.abs(vz)) / GLIDER_FULL_SPEED, 1) : 0;
      this.level = moveTowards(this.level, target, dt / GLIDER_LEVEL_TIME);
      this.fade = moveTowards(this.fade, gliding ? 1 : 0, dt / GLIDER_FADE_TIME);
    }
    return {
      oneShots,
      idle: { playing: out, volume: out ? (1 - this.level) * this.fade : 0 },
      moving: { playing: out, volume: out ? this.level * this.fade : 0 },
    };
  }
}

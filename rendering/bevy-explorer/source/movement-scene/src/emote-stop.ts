import { AvatarAnimationState, MovementAnimation } from '@dcl/sdk/ecs'

// How long a playing emote takes to leave the pose once the movement animation turns non-idle under it: long enough
// to read as the emote easing out, where a gait's 0.1 s blend cuts it. The engine gives an ended emote no fade of its
// own. It ends the emote on the frame the animation turns non-idle and fades each clip it starts in over the whole pose
// below it, the emote included, so the emote is gone when the transition of the last clip started ends. The exit is
// set here, on those transitions: a walk that follows the first clip a frame later would otherwise take the emote out
// over its own 0.1 s.
export const EMOTE_STOP_SECONDS = 0.25;

// Ticks in a row the engine's report stays the same, while its clip should advance, before the scene takes it that an
// emote plays: one tick can repeat a report without an emote (a clip still loading).
const EMOTE_FROZEN_TICKS = 2;

// Ends a playing emote over EMOTE_STOP_SECONDS when the published animation turns non-idle (input, the air, a
// movePlayerTo): until that mark, every looping clip the scene starts gets a transition that ends there, or its own
// when that is longer. A one-shot keeps its own transition and ends the stop, so a jump's take-off takes the emote out
// over its own blend. The transitions go out with the animation, so a remote avatar shows this exit only when the
// animation reaches it before the emote's stop: a looping emote's stop goes out over Pulse within a frame or two and applies
// at once, while a receiver holds the animation about a packet interval. When the stop comes first, the remote emote
// fades over the transition of the clip the avatar already holds.
// The scene tells an emote plays from the engine's report of the scene's clip (`activeAnimationState`): its playback
// time stays frozen while an emote overrides that clip. It also stays frozen while a triggered emote's clip loads
// (the idle still shows) and while a stand-in plays for a scene clip that loads; past two ticks of that, the next turn
// to non-idle gets the 0.25 s too.
export class EmoteStop {
  // the engine's report last tick, copied so that a report updated in place cannot match itself
  private prev: AvatarAnimationState | undefined = undefined;
  private frozenTicks = 0;
  private wasIdle = true;
  // s since the animation turned non-idle under a playing emote, while the stop lasts
  private since: number | undefined = undefined;

  // `played`: the engine's last report; `dt`: the engine time this tick covers.
  update(animation: MovementAnimation, played: AvatarAnimationState | undefined, dt: number) {
    const emotePlays = this.emotePlays(played);
    if (this.since !== undefined) this.since += dt;
    if (this.wasIdle && !animation.idle && emotePlays) this.since = 0;
    this.wasIdle = animation.idle;
    if (this.since === undefined) return;
    if (!animation.loop || this.since >= EMOTE_STOP_SECONDS) {
      this.since = undefined;
      return;
    }
    animation.transitionSeconds = Math.max(animation.transitionSeconds ?? 0, EMOTE_STOP_SECONDS - this.since);
  }

  private emotePlays(played: AvatarAnimationState | undefined): boolean {
    const prev = this.prev;
    this.prev = played && { ...played };
    const frozen = played !== undefined && prev !== undefined && advances(played)
      && played.src === prev.src && played.loopCount === prev.loopCount && played.playbackTime === prev.playbackTime;
    this.frozenTicks = frozen ? this.frozenTicks + 1 : 0;
    return this.frozenTicks >= EMOTE_FROZEN_TICKS;
  }
}

// Whether the engine's clip moves on from one frame to the next when nothing overrides it: a one-shot that has run out
// stays at its end.
function advances(played: AvatarAnimationState): boolean {
  return played.speed > 0 && played.duration > 0 && (played.loop || played.playbackTime < played.duration);
}

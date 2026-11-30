// The avatar's turn toward its heading. Its own module so the tests run it without loading the movement model.
import { TURN_SHARE, TURN_STEP } from './constants';

const RAD = Math.PI / 180;

// The facing after `time` seconds of turning from `orientation` toward `target` (degrees, the signed gap between them
// the turn to make).
//
// Each TURN_STEP the facing moves TURN_SHARE of the way to the heading along the rotation between them (a normalized
// quaternion lerp): a gap of g degrees closes by 2 * atan2(f sin(g/2), 1 - f + f cos(g/2)), so a small gap eases out
// exponentially and an about-turn opens at 22.6 degrees a step. A tick runs the whole number of equal steps nearest
// its length in TURN_STEPs (at least one), each taking the share that compounds to TURN_SHARE over a whole TURN_STEP.
// A tick of whole steps (10, 30 or 60 fps, or the longest tick) so turns exactly as far as 60 fps does in the same
// time, no tick snaps to the heading, and a 60 fps frame a little longer or shorter than TURN_STEP is still one step.
// One share for the whole tick would not do: the lerp's share does not add up over a wide gap, so an about-turn at
// 10 fps would run 17 degrees ahead of 60 fps after 0.1 s.
export function turnToward(orientation: number, target: number, time: number): number {
  const steps = Math.max(1, Math.round(time / TURN_STEP));
  const f = 1 - Math.pow(1 - TURN_SHARE, time / steps / TURN_STEP);
  for (let i = 0; i < steps; i++) {
    const gap = (target - orientation) * RAD;
    orientation += 2 * Math.atan2(f * Math.sin(gap / 2), 1 - f + f * Math.cos(gap / 2)) / RAD;
  }
  return orientation;
}

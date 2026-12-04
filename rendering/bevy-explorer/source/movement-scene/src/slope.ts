// The avatar on a face too steep to stand on (ground.ts, steepAngle). It slides down the face, speeding up at g along
// it (src/vertical.ts), and is in the air for the jump: the jump from the ground waits for the coyote time to pass, and
// the glider does not open. Faces that hold it still (a groove, a corner) leave it stuck, which counts as ground.
import { Vector3 } from '@dcl/sdk/math';
import { playerPosition, prevPlayerPosition, tickTime } from '.';
import { SLIDE_ANGLE, STUCK_SPEED } from './constants';
import { steepAngle } from './ground';

export type Slope = {
  angle: number; // from the vertical (degrees), of the steep face the avatar rests on; 0: none
  entered: boolean; // the first tick on a steep face
  stuck: boolean; // on a steep face this tick and the last, having moved at most STUCK_SPEED between them
  slidePose: boolean; // the slide pose's target: on a face SLIDE_ANGLE or steeper, stuck or not
};

export function noSlope(): Slope {
  return { angle: 0, entered: false, stuck: false, slidePose: false };
}

// The slope after a tick that finds the avatar on a face of `angle` (0: none), having moved at `speed` (m/s) since the
// last tick.
export function nextSlope(s: Slope, angle: number, speed: number) {
  const was = s.angle > 0;
  s.angle = angle;
  s.entered = angle > 0 && !was;
  s.stuck = angle > 0 && was && speed <= STUCK_SPEED;
  s.slidePose = angle >= SLIDE_ANGLE;
}

// This tick's slope, for the vertical model and the animation.
export const slope: Slope = noSlope();

// `onFace`: the avatar may rest on a steep face this tick (it is not on the ground, climbing a step or pushed up).
export function updateSlope(onFace: boolean) {
  const moved = Vector3.distance(playerPosition, prevPlayerPosition);
  nextSlope(slope, onFace ? steepAngle : 0, tickTime > 0 ? moved / tickTime : Infinity);
}

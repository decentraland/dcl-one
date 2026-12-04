// The avatar on a face too steep to stand on (ground.ts, steepAngle and steepNormal). It slides down the face, speeding
// up at g along it (src/vertical.ts), and is in the air for the jump: the jump from the ground waits for the coyote
// time to pass, and the glider does not open. Faces that hold it still (a groove, a corner) leave it stuck, which
// counts as ground.
import { Vector3 } from '@dcl/sdk/math';
import { playerPosition, prevPlayerPosition, tickTime } from '.';
import { SLIDE_ANGLE, STUCK_RISE_SPEED, STUCK_SPEED, VEC3_ZERO } from './constants';
import { steepAngle, steepNormal } from './ground';

export type Slope = {
  angle: number; // from the vertical (degrees), of the steep face the avatar rests on; 0: none
  normal: Vector3.MutableVector3; // that face's unit normal; zero: none
  entered: boolean; // the first tick on a steep face
  resting: boolean; // on a steep face, having moved up at most STUCK_RISE_SPEED since the last tick
  stuck: boolean; // resting on a steep face this tick and the last, having moved at most STUCK_SPEED between them
  slidePose: boolean; // the slide pose's target: on a face SLIDE_ANGLE or steeper, stuck or not
};

export function noSlope(): Slope {
  return { angle: 0, normal: Vector3.Zero(), entered: false, resting: false, stuck: false, slidePose: false };
}

// The slope after a tick that finds the avatar on a face of `angle` (0: none) with the unit normal `normal` (by default
// the face of that angle that faces +x), having moved at `speed` (m/s) since the last tick, `rise` (m/s) of it up.
export function nextSlope(s: Slope, angle: number, speed: number, normal?: Vector3, rise = 0) {
  const was = s.angle > 0;
  const rested = s.resting;
  s.angle = angle;
  const a = angle * Math.PI / 180;
  if (angle === 0) Vector3.copyFrom(VEC3_ZERO, s.normal);
  else if (normal !== undefined) Vector3.copyFrom(normal, s.normal);
  else Vector3.copyFromFloats(Math.sin(a), Math.cos(a), 0, s.normal);
  s.entered = angle > 0 && !was;
  s.resting = angle > 0 && rise <= STUCK_RISE_SPEED;
  s.stuck = s.resting && rested && speed <= STUCK_SPEED;
  s.slidePose = angle >= SLIDE_ANGLE;
}

// This tick's slope, for the vertical model, the horizontal reply and the animation.
export const slope: Slope = noSlope();

// `onFace`: the avatar may rest on a steep face this tick (it is not on the ground, climbing a step or pushed up).
export function updateSlope(onFace: boolean) {
  const moved = Vector3.distance(playerPosition, prevPlayerPosition);
  const rise = playerPosition.y - prevPlayerPosition.y;
  nextSlope(slope, onFace ? steepAngle : 0, tickTime > 0 ? moved / tickTime : Infinity, steepNormal,
    tickTime > 0 ? rise / tickTime : 0);
}

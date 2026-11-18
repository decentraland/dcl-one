import { ColliderLayer, engine, Entity, InputAction, inputSystem, RaycastQueryType, RaycastShape, raycastSystem, RaycastSystemCallback, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math';
import { groundDistance, grounded, GROUNDED_ANGLE_Y_LEN, lastGroundTime, prevGrounded, probesAllowSnap, setGrounded } from './ground';
import {
  EXTERNAL_UP_DAMP_TIME, EXTERNAL_UP_DECEL, FIXED_STEP, GLIDE_COOLDOWN, GLIDE_MIN_GROUND_DISTANCE, GRAVITY,
  GRAVITY_RISE_FACTOR, GROUND_SNAP_HEIGHT, INPUT_DELAY_TICKS, JUMP_COYOTE_TIME, JUMP_GRACE_STEPS, JUMP_TO_GLIDE_TIME,
  LONG_JUMP_GRAVITY_SCALE, LONG_JUMP_TIME, MAX_FIXED_STEPS, MAX_STEP_HEIGHT, MAX_UNREQUESTED_LIFT, MIN_STEP_HEIGHT,
  PLAYER_COLLIDER_RADIUS, POSITION_CORRECTION_TIME, STEP_CLEARANCE_EXCESS, VEC3_ZERO,
} from './constants';
import { engineDriven, horizontalResync, playerPosition, prevPlayerPosition, prevActualVelocity, prevExternalVelocity, prevRequestedVelocity, stepTime, tickTime, velocity } from '.';
import { movementAxis } from './horizontal';
import { glideEnabled, glidingFallingSpeed, jumpHeight, maxAirJumps, maxGroundJumps, sprintJumpHeight, sprintSpeed } from './parameters';
import { frameTime, replyDelay, tickAdvance } from './clock';

const G = -GRAVITY.y;

export function updateVerticalVelocity() {
  if (engineDriven) {
    // Hold the grounded state while the engine drives us (see engineDriven): a lerp lifting
    // us off the ground must not read as a fall, nor arrive as a landing. A jump press still
    // goes through so the player can cancel the move.
    // ... unless an upward push launches us off it
    setGrounded(isLaunched() ? false : prevGrounded);
    unrequestedLift = 0;
    applyJumpAndGravity(true);
    return;
  }
  stepUp();
  applyJumpAndGravity(false);
  snapToGround();
}

// ---------------------------------------------------------------- jump and gravity
// Integrated in fixed steps on the same clock as the horizontal model (see clock.ts).

// Height the current (or next) jump was launched for (a tapped jump's apex).
export var currentJumpHeight = 0;
// Feet height at launch while the jump is rising; undefined otherwise.
export var jumpStartHeight: number | undefined = undefined;
// In-air jumps are not supported; kept for the animation selector.
export var isDoubleJump = false;
export var isGliding = false;

type VState = {
  vy: number; // vertical velocity from gravity and jumps
  step: number; // steps run so far
  lastGroundedStep: number;
  triggerStep: number; // step the latest press is due on
  consumedStep: number; // step the latest jump launched on
  jumpCount: number; // jumps since the ground (falling past the grace window counts as one)
  glideWanted: boolean;
  gliding: boolean;
  glideEndStep: number;
  launched: boolean; // a jump launched during the last advance
};
const NEVER = -1e9;
const vstate: VState = { vy: 0, step: 0, lastGroundedStep: NEVER, triggerStep: NEVER, consumedStep: NEVER, jumpCount: 0, glideWanted: false, gliding: false, glideEndStep: NEVER, launched: false };
const vprobe: VState = { ...vstate };
var vpending = 0;
// Vertical velocity from external impulses and forces, kept apart from vy.
var externalY = 0;
var jumpWasPressed = false;
var prevJumpPressed = false;

function copyVState(from: VState, to: VState) {
  to.vy = from.vy; to.step = from.step; to.lastGroundedStep = from.lastGroundedStep; to.triggerStep = from.triggerStep;
  to.consumedStep = from.consumedStep; to.jumpCount = from.jumpCount; to.glideWanted = from.glideWanted;
  to.gliding = from.gliding; to.glideEndStep = from.glideEndStep; to.launched = from.launched;
}

function launchSpeed(): number {
  // Use the more conservative of prev requested vs prev actual so external forces (impulses,
  // moving platforms) don't inflate the running jump.
  const req = Math.sqrt(prevRequestedVelocity.x * prevRequestedVelocity.x + prevRequestedVelocity.z * prevRequestedVelocity.z);
  const act = Math.sqrt(prevActualVelocity.x * prevActualVelocity.x + prevActualVelocity.z * prevActualVelocity.z);
  const running = inputSystem.isPressed(InputAction.IA_MODIFIER) && Vector3.lengthSquared(movementAxis) > 0;
  const maxHeight = running ? sprintJumpHeight : jumpHeight;
  const k = sprintSpeed > 0 ? Math.min(1, Math.max(0, Math.min(req, act) / sprintSpeed)) : 0;
  currentJumpHeight = jumpHeight + (maxHeight - jumpHeight) * k;
  return Math.sqrt(2 * Math.max(0, currentJumpHeight) * G * GRAVITY_RISE_FACTOR);
}

function vstep(s: VState, pressed: boolean, onGroundTick: boolean, noGravity: boolean, h: number) {
  s.step++;
  let justJumped = false;
  const onGround = onGroundTick && s.vy <= 0;
  if (onGround) {
    s.lastGroundedStep = s.step;
    s.jumpCount = 0;
  }

  // the grace window both buffers an early press and allows a late jump off an edge
  const grace = s.vy > 0 || s.step < JUMP_GRACE_STEPS ? 0 : JUMP_GRACE_STEPS;
  const coyote = s.step - s.lastGroundedStep < grace;
  if (!onGround && !coyote) s.jumpCount = Math.max(s.jumpCount, 1);
  const canJump = s.jumpCount === 0 && (onGround || coyote) && maxGroundJumps > 0 && jumpHeight > 0;
  const wants = s.step === s.triggerStep || s.step <= s.triggerStep + grace;
  if (canJump && wants) {
    s.vy = launchSpeed();
    justJumped = true;
    s.launched = true;
    s.jumpCount++;
    s.triggerStep = NEVER;
    s.consumedStep = s.step;
  }

  if (!onGround || justJumped) {
    if (!noGravity || s.vy > 0) {
      let g = G;
      if (pressed && (s.step - s.consumedStep) * h < LONG_JUMP_TIME) g *= LONG_JUMP_GRAVITY_SCALE;
      if (s.vy > 0) g *= GRAVITY_RISE_FACTOR;
      s.vy -= g * h;
      if (noGravity) s.vy = Math.max(0, s.vy);
    }
  } else {
    s.vy = 0;
  }

  // glide: a fresh press in the air once the ground jump is spent, held to keep gliding
  const canGlide = glideEnabled && s.jumpCount > maxAirJumps && !onGround && groundDistance > GLIDE_MIN_GROUND_DISTANCE;
  s.glideWanted = (s.glideWanted || (canGlide && s.step === s.triggerStep)) && pressed;
  const ready = (s.step - s.consumedStep) * h >= JUMP_TO_GLIDE_TIME && (s.step - s.glideEndStep) * h >= GLIDE_COOLDOWN;
  if (!s.gliding && s.glideWanted && canGlide && ready) {
    s.gliding = true;
  } else if (s.gliding && (!pressed || !canGlide)) {
    s.gliding = false;
    s.glideEndStep = s.step;
  }
  if (s.gliding) s.vy = Math.max(s.vy, -glidingFallingSpeed);
}

function vadvance(s: VState, pressed: boolean, onGround: boolean, noGravity: boolean, t: number): number {
  let n = 0;
  while (t >= FIXED_STEP - 1e-9 && n < MAX_FIXED_STEPS) {
    vstep(s, pressed, onGround, noGravity, FIXED_STEP);
    t -= FIXED_STEP;
    n++;
    // after a launch the ground is left behind for the rest of the tick
    if (s.launched) onGround = false;
  }
  return n === MAX_FIXED_STEPS ? 0 : t;
}

function applyJumpAndGravity(noGravity: boolean) {
  const pressed = inputSystem.isPressed(InputAction.IA_JUMP);

  if (horizontalResync) {
    // the engine moved us at another velocity: continue from what it applied
    vstate.vy = prevActualVelocity.y;
    externalY = 0;
  }

  // external vertical velocity: upward fades, downward is stopped by the ground
  externalY += prevExternalVelocity.y;
  if (externalY > 0) {
    externalY *= Math.exp(-tickTime / EXTERNAL_UP_DAMP_TIME);
    externalY = Math.max(0, externalY - EXTERNAL_UP_DECEL * tickTime);
  } else if (grounded) {
    externalY = 0;
  }

  const onGround = grounded && !isLaunched();
  const stepPressed = INPUT_DELAY_TICKS > 0 ? prevJumpPressed : pressed;
  vstate.launched = false;
  vpending = vadvance(vstate, stepPressed, onGround, noGravity, vpending + tickAdvance);
  if (vstate.launched) {
    jumpStartHeight = playerPosition.y;
    stepping = false;
    setGrounded(false);
  }

  // a press is due on the first step after this frame
  if (pressed && !jumpWasPressed) vstate.triggerStep = vstate.step + 1;
  jumpWasPressed = pressed;
  prevJumpPressed = pressed;

  // the reply is held until the next one lands: answer with the state predicted for then
  let vy = vstate.vy;
  if (replyDelay > 0 && frameTime > 0) {
    copyVState(vstate, vprobe);
    vprobe.launched = false;
    vadvance(vprobe, pressed, onGround && !vstate.launched, noGravity, vpending + 2 * replyDelay * frameTime);
    vy = vprobe.vy;
  }

  isGliding = vstate.gliding;
  if (vstate.vy <= 0 || isGliding) jumpStartHeight = undefined;

  // a step-up owns the vertical velocity while it climbs
  if (stepping) return;
  velocity.y = vy + externalY;
}

